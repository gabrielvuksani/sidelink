import Foundation

struct DiscoveredBackend: Identifiable, Equatable {
	let id: String
	var name: String
	var url: String
	var lastSeenAt: Date
}

enum PendingAppleAuthMode {
	case signIn
	case reauth
}

struct PendingAppleAuthContext {
	let mode: PendingAppleAuthMode
	let appleId: String
	let password: String
	let accountId: String?
	var trustedPhoneNumbers: [AppleTrustedPhoneNumberDTO] = []
	/// The computer's words for where the code went, and for why none was sent.
	var codeHint: String?
	var codeProblem: String?

	/// Takes over what the computer last said about the request.
	func updated(with request: HelperAppleAuthPayloadDTO) -> PendingAppleAuthContext {
		var next = self
		next.trustedPhoneNumbers = request.trustedPhoneNumbers ?? []
		next.codeHint = request.codeHint
		next.codeProblem = request.codeProblem
		return next
	}
}

struct HelperPairingPayload: Decodable {
	let code: String
	let backendUrl: String
	let apiBasePath: String?
	let serverName: String?
	let serverVersion: String?
}

struct SourceCatalog: Identifiable {
	let sourceId: String?
	let sourceURL: String
	let manifest: SourceManifestDTO
	let isBuiltIn: Bool

	var id: String { sourceId ?? sourceURL }
}

/// A source whose apps did not load. It is still there, so it can be tried again and removed.
struct FailedSource: Identifiable {
	let sourceId: String?
	let url: String
	/// Without its apps only the computer knows how it is called.
	let name: String?
	let problem: String
	let isBuiltIn: Bool

	var id: String { sourceId ?? url }
}

/// A source from a link that somebody opened, until they say whether to add it.
struct AskedSource: Identifiable {
	let id = UUID()
	let url: String
	var isBeingAdded = false
}
