import { readFileSync } from "node:fs";
import type { Project } from "./store";

function object(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${name} must be an object`);
  return Object.fromEntries(Object.entries(value));
}
function string(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} must be a nonempty string`);
  return value;
}
export function orchestratorModel(value: unknown): string | undefined {
  if (value === undefined) return;
  const model = string(value, "spec.orchestrator.model");
  if (model.length > 512 || model.startsWith("-") || /[\u0000-\u001f]/.test(model)) throw new Error("Invalid spec.orchestrator.model");
  return model;
}
export function readManifest(path: string): Project {
  return parseManifest(Bun.YAML.parse(readFileSync(path, "utf8")));
}
export function parseManifest(parsed: unknown): Project {
  const root = object(parsed, "manifest"), metadata = object(root.metadata, "metadata"), spec = object(root.spec, "spec");
  if ((root.apiVersion !== "pod/v1alpha1" && root.apiVersion !== "fleet/v1alpha1") || root.kind !== "Project") throw new Error("Expected apiVersion pod/v1alpha1 (or legacy fleet/v1alpha1) and kind Project");
  const id = string(metadata.id, "metadata.id"), name = string(metadata.name, "metadata.name");
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) throw new Error("metadata.id must be a lowercase hyphenated identifier");
  if (spec.reportsTo !== "atlas") throw new Error("spec.reportsTo must be atlas");
  const orchestrator = object(spec.orchestrator, "spec.orchestrator");
  for (const key of ["template", "version", "provider"]) string(orchestrator[key], `spec.orchestrator.${key}`);
  orchestratorModel(orchestrator.model);
  const policies = object(spec.policies, "spec.policies");
  for (const key of ["allowProductionDeploy", "allowProtectedBranchMerge", "allowCrossProjectAccess"]) if (typeof policies[key] !== "boolean") throw new Error(`spec.policies.${key} must be boolean`);
  const execution = object(spec.execution, "spec.execution");
  if (!Number.isInteger(execution.maxConcurrentWorkers) || typeof execution.maxConcurrentWorkers !== "number" || execution.maxConcurrentWorkers < 1) throw new Error("spec.execution.maxConcurrentWorkers must be a positive integer");
  if (typeof execution.requireReview !== "boolean") throw new Error("spec.execution.requireReview must be boolean");
  const lifecycle = object(spec.lifecycle, "spec.lifecycle");
  if (typeof lifecycle.desiredState !== "string" || !["active", "paused", "archived"].includes(lifecycle.desiredState)) throw new Error("spec.lifecycle.desiredState must be active, paused, or archived");
  return { id, name, manifest: JSON.stringify(root), state: "draft" };
}
