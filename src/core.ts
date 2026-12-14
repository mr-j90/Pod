import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { GithubIssue } from "./beat";
import type { ProjectManifest } from "./store";

export const maxBotNameLength = 512;
export const laneLabelPrefix = "pod:lane:";

export function laneLabel(name: string) {
  const label = laneLabelPrefix + name;
  if (label.length <= 50) return label;
  return `${label.slice(0, 33)}:${createHash("sha256").update(name).digest("hex").slice(0, 16)}`;
}

export function routingLabels(labels: unknown): string[] {
  return Array.isArray(labels) ? labels.filter(label => typeof label === "string" && label.toLowerCase().startsWith(laneLabelPrefix)) : [];
}
const projectBotPrefix = "pod-";

function object(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${name} must be an object`);
  return Object.fromEntries(Object.entries(value));
}
function string(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} must be a nonempty string`);
  return value;
}
export function projectId(value: unknown): string {
  const id = string(value, "metadata.id");
  if (id.length > maxBotNameLength - projectBotPrefix.length || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) {
    throw new Error("metadata.id must be a lowercase hyphenated identifier that fits in an Orca bot name");
  }
  return id;
}
export function projectBotName(id: string, qualifier?: string) {
  const suffix = qualifier ? `-${qualifier}` : "";
  return `${projectBotPrefix}${projectId(id).slice(0, maxBotNameLength - projectBotPrefix.length - suffix.length)}${suffix}`;
}
export function orchestratorModel(value: unknown, field = "spec.orchestrator.model"): string | undefined {
  if (value === undefined) return;
  const model = string(value, field);
  if (model.length > 80 || model.startsWith("-") || /[\u0000-\u001f]/.test(model)) throw new Error(`Invalid ${field}`);
  return model;
}
export function githubRepository(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\/[a-z0-9_.-]+$/i.test(value) &&
    !/\/\.\.?$/.test(value);
}

export function githubSource(repository: string) {
  return `github:${repository.toLowerCase()}`;
}

export function defaultProject(repository: string, id = repository.split("/")[1].toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "project") {
  return parseManifest({
    apiVersion: "pod/v1alpha1", kind: "Project", metadata: { id, name: repository },
    spec: {
      reportsTo: "atlas",
      orchestrator: { template: "project-orchestrator", version: "0.1.0", provider: "codex" },
      beat: { enabled: true, pollingInterval: "1m", preferWebhooks: false },
      integrations: { github: { repositories: [repository.toLowerCase()], credentialRef: "github-cli", issueTitlePrefix: "[pod-e2e]" } },
      execution: { maxConcurrentWorkers: 1, requireReview: true },
      policies: { allowProductionDeploy: false, allowProtectedBranchMerge: false, allowCrossProjectAccess: false },
      lifecycle: { desiredState: "active" },
    },
  });
}
export function issueTitlePrefix(value: unknown): string | undefined {
  if (value === undefined) return;
  return string(value, "GitHub issueTitlePrefix");
}
export function workerConcurrency(value: unknown, field = "spec.execution.maxConcurrentWorkers"): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new Error(`${field} must be a positive safe integer`);
  return value;
}

export type ProjectSpec = {
  beat?: { enabled?: boolean; pollingInterval?: string };
  lifecycle?: { desiredState?: string };
  orchestrator?: { template?: string; version?: string; provider?: string; model?: string };
  triage?: { model?: string };
  orchestrators?: unknown;
  defaultLane?: unknown;
  integrations?: { github?: { repositories?: string[]; issueTitlePrefix?: string } };
  execution?: { maxConcurrentWorkers?: number };
};

export function specFor(project: ProjectManifest): ProjectSpec { return JSON.parse(project.manifest).spec ?? {}; }

export type Lane = { name: string; labels: string[]; titlePrefix?: string; maxConcurrentWorkers: number; model?: string; focus?: string };

export function projectWorkerLimit(orchestrators: unknown, limit: unknown) {
  return orchestrators !== undefined && limit === undefined ? Infinity : workerConcurrency(limit);
}

export function projectLanes(id: string, spec: Pick<ProjectSpec, "orchestrators" | "defaultLane">, baseModel?: string, legacyLimit = 1): Lane[] {
  const fallback = { name: "default", labels: [], maxConcurrentWorkers: 1, model: baseModel };
  if (spec.defaultLane !== undefined && typeof spec.defaultLane !== "boolean") throw new Error("spec.defaultLane must be a boolean");
  if (spec.orchestrators === undefined) {
    if (spec.defaultLane === false) throw new Error("spec.defaultLane can be false only when spec.orchestrators is set");
    return [{ ...fallback, maxConcurrentWorkers: legacyLimit }];
  }
  if (!Array.isArray(spec.orchestrators)) throw new Error("spec.orchestrators must be an array");
  const names = new Set<string>();
  const lanes: Lane[] = [];
  for (const item of spec.orchestrators) {
    const lane = object(item, "spec.orchestrators entry");
    const name = string(lane.name, "Lane name");
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || (name !== "default" && projectBotPrefix.length + id.length + name.length + 1 > maxBotNameLength)) {
      throw new Error(`Invalid lane name ${name}. Use a lowercase hyphenated identifier that fits in the Orca bot name`);
    }
    if (names.has(name)) throw new Error(`Duplicate lane name ${name}`);
    names.add(name);
    const field = `Lane ${name}`;
    const maxConcurrentWorkers = lane.maxConcurrentWorkers === undefined ? 1 : workerConcurrency(lane.maxConcurrentWorkers, `${field} maxConcurrentWorkers`);
    const model = orchestratorModel(lane.model, `${field} model`) ?? baseModel;
    const focus = lane.focus === undefined ? undefined : string(lane.focus, `${field} focus`);
    if (focus !== undefined && (focus.length > 240 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(focus))) {
      throw new Error(`${field} focus must be at most 240 characters on one line`);
    }
    const settings = { maxConcurrentWorkers, model, ...(focus !== undefined && { focus: focus.trim() }) };
    if (name === "default") {
      if (lane.match !== undefined || spec.defaultLane === false) throw new Error("The default lane has no match and requires spec.defaultLane to be enabled");
      lanes.unshift({ ...fallback, ...settings });
      continue;
    }
    const match = object(lane.match, `${field} match`);
    if (match.labels !== undefined && !Array.isArray(match.labels)) throw new Error(`${field} match.labels must be an array`);
    const labels = (match.labels ?? []).map(label => string(label, `${field} match.labels entry`).toLowerCase());
    const titlePrefix = match.titlePrefix === undefined ? undefined : string(match.titlePrefix, `${field} match.titlePrefix`);
    if (!labels.length && !titlePrefix) throw new Error(`${field} match needs labels or a titlePrefix`);
    for (const other of lanes) {
      const duplicateLabel = labels.find(label => other.labels.includes(label));
      if (duplicateLabel) throw new Error(`Lanes ${other.name} and ${name} overlap on label ${duplicateLabel}`);
    }
    lanes.push({ name, labels, titlePrefix, ...settings });
  }
  if (!names.has("default") && spec.defaultLane !== false) lanes.unshift(fallback);
  if (!lanes.length) throw new Error("spec.orchestrators must configure at least one lane");
  return lanes;
}

export function eligibleIssue(issue: GithubIssue, prefix?: string) {
  return issue.state === "open" && Number.isSafeInteger(issue.number) && issue.number > 0 && typeof issue.title === "string" &&
    (!prefix || issue.title.startsWith(prefix));
}

export function routeIssue(lanes: Lane[], issue: GithubIssue): { lane?: Lane; explicit?: string[]; conflict?: boolean; triage?: boolean } {
  const focused = lanes.some(lane => lane.focus !== undefined);
  const explicit = focused ? routingLabels(issue.labels) : [];
  if (explicit.length) {
    const label = explicit[0].toLowerCase();
    const lane = lanes.find(lane => laneLabel(lane.name) === label);
    return { explicit, lane, conflict: explicit.length !== 1 || (!lane && label !== laneLabel("default")) };
  }
  const labels = Array.isArray(issue.labels) ? issue.labels.filter(label => typeof label === "string").map(label => label.toLowerCase()) : undefined;
  if (focused && !labels) return {};
  const matches: Lane[] = [];
  for (const lane of lanes) {
    if (lane.name === "default" || (lane.titlePrefix && !issue.title.startsWith(lane.titlePrefix))) continue;
    if (lane.labels.length) {
      if (!labels) return {};
      if (!lane.labels.some(label => labels.includes(label))) continue;
    }
    if (!focused) return { lane };
    matches.push(lane);
  }
  if (focused) return matches.length === 1 ? { lane: matches[0] } : { triage: true };
  return { lane: lanes.find(lane => lane.name === "default") };
}

export function canUpdateLanes(previous: ProjectManifest, project: ProjectManifest) {
  const before = specFor(previous), after = specFor(project);
  const left = before.orchestrator, right = after.orchestrator;
  const canonicalRepositories = (spec: ProjectSpec) => {
    const repositories = spec.integrations?.github?.repositories;
    return Array.isArray(repositories) ? repositories.map(repo => githubRepository(repo) ? repo.toLowerCase() : repo) : repositories;
  };
  return (before.orchestrators !== undefined || after.orchestrators !== undefined) &&
    before.lifecycle?.desiredState === "active" && after.lifecycle?.desiredState === "active" &&
    left?.provider === right?.provider && left?.template === right?.template && left?.version === right?.version &&
    JSON.stringify(canonicalRepositories(before)) === JSON.stringify(canonicalRepositories(after));
}

export function nextBeatPollAt(value: unknown, now = new Date()): string {
  const match = typeof value === "string" ? /^(\d+)(s|m|h)$/.exec(value) : null;
  const seconds = match ? Number(match[1]) * (match[2] === "h" ? 3600 : match[2] === "m" ? 60 : 1) : 0;
  const next = new Date(now.getTime() + seconds * 1000);
  if (!Number.isSafeInteger(seconds * 1000) || seconds < 1 || !Number.isFinite(next.getTime())) throw new Error("Invalid polling interval");
  return next.toISOString();
}
export function readManifest(path: string): ProjectManifest {
  return parseManifest(Bun.YAML.parse(readFileSync(path, "utf8")));
}
export function parseManifest(parsed: unknown): ProjectManifest {
  const root = object(parsed, "manifest"), metadata = object(root.metadata, "metadata"), spec = object(root.spec, "spec");
  if ((root.apiVersion !== "pod/v1alpha1" && root.apiVersion !== "fleet/v1alpha1") || root.kind !== "Project") throw new Error("Expected apiVersion pod/v1alpha1 (or legacy fleet/v1alpha1) and kind Project");
  const id = projectId(metadata.id), name = string(metadata.name, "metadata.name");
  if (spec.reportsTo !== "atlas") throw new Error("spec.reportsTo must be atlas");
  const orchestrator = object(spec.orchestrator, "spec.orchestrator");
  for (const key of ["template", "version", "provider"]) string(orchestrator[key], `spec.orchestrator.${key}`);
  orchestratorModel(orchestrator.model);
  if (spec.triage !== undefined) orchestratorModel(object(spec.triage, "spec.triage").model, "spec.triage.model");
  if (spec.beat !== undefined) {
    const beat = object(spec.beat, "spec.beat");
    if (beat.enabled === true || beat.pollingInterval !== undefined) nextBeatPollAt(beat.pollingInterval);
  }
  if (spec.integrations !== undefined) {
    const integrations = object(spec.integrations, "spec.integrations");
    if (integrations.github !== undefined) issueTitlePrefix(object(integrations.github, "spec.integrations.github").issueTitlePrefix);
  }
  const policies = object(spec.policies, "spec.policies");
  for (const key of ["allowProductionDeploy", "allowProtectedBranchMerge", "allowCrossProjectAccess"]) if (typeof policies[key] !== "boolean") throw new Error(`spec.policies.${key} must be boolean`);
  const execution = object(spec.execution, "spec.execution");
  const limit = projectWorkerLimit(spec.orchestrators, execution.maxConcurrentWorkers);
  for (const { name, labels } of projectLanes(id, spec, undefined, limit)) {
    if (routingLabels(labels).length) throw new Error(`Lane ${name} match.labels uses the reserved ${laneLabelPrefix} prefix`);
  }
  if (typeof execution.requireReview !== "boolean") throw new Error("spec.execution.requireReview must be boolean");
  const lifecycle = object(spec.lifecycle, "spec.lifecycle");
  if (typeof lifecycle.desiredState !== "string" || !["active", "paused", "archived"].includes(lifecycle.desiredState)) throw new Error("spec.lifecycle.desiredState must be active, paused, or archived");
  return { id, name, manifest: JSON.stringify(root), state: "draft" };
}
