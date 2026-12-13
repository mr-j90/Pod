import CryptoKit
import Foundation
import LocalAuthentication
import Security

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data(("Pod approval: " + message + "\n").utf8))
    exit(1)
}

struct Decision: Decodable {
    let version: String
    let id: String
    let projectId: String?
    let action: String
    let manifestHash: String?
    let repoPath: String?
    let mcpUrl: String?
    let decision: String
}

guard SecureEnclave.isAvailable else { fail("This Mac does not have an available Secure Enclave") }
let arguments = CommandLine.arguments
do {
    switch arguments.dropFirst().first {
    case "enroll" where arguments.count == 2:
        guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
                                                          [.privateKeyUsage, .userPresence], nil) else {
            fail("Could not create a user-presence key policy")
        }
        let key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: access)
        let entry = ["keyRef": key.dataRepresentation.base64EncodedString(),
                     "publicKey": key.publicKey.derRepresentation.base64EncodedString()]
        FileHandle.standardOutput.write(try JSONEncoder().encode(entry))
    case "sign" where arguments.count == 3:
        guard let keyRef = Data(base64Encoded: arguments[2]) else { fail("Invalid enrolled Secure Enclave key") }
        let payload = try FileHandle.standardInput.readToEnd() ?? Data()
        let decision = try JSONDecoder().decode(Decision.self, from: payload)
        guard decision.version == "pod.approval.v1", ["approved", "rejected"].contains(decision.decision) else { fail("Invalid decision") }
        let context = LAContext()
        context.touchIDAuthenticationAllowableReuseDuration = 0
        let verb = decision.decision == "approved" ? "Approve" : "Reject"
        let details = [decision.repoPath, decision.mcpUrl, decision.manifestHash].compactMap { $0 }.joined(separator: "\n")
        context.localizedReason = "\(verb) Pod \(decision.action) for \(decision.projectId ?? "Atlas")\nApproval \(decision.id)\n\(details)"
        let key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: keyRef, authenticationContext: context)
        print(try key.signature(for: payload).derRepresentation.base64EncodedString())
    default:
        fail("Usage: pod-approval enroll | pod-approval sign <key-reference>")
    }
} catch {
    fail(error.localizedDescription)
}
