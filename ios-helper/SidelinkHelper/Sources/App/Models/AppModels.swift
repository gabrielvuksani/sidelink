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

/// A code that is open for one Apple Account, with everything the phone shows about it. An answer changes only the one
/// it is about.
struct PendingAppleAuthContext: Identifiable {
	let mode: PendingAppleAuthMode
	let appleId: String
	let password: String
	let accountId: String?
	/// The computer's name for this one request, and how long the code can still be entered. An older computer says neither.
	var requestId: String?
	var msLeft: Int?
	var codesSent: Int?
	var trustedPhoneNumbers: [AppleTrustedPhoneNumberDTO] = []
	/// The computer's words for where the code went, and for why none was sent.
	var codeHint: String?
	var codeProblem: String?
	/// Another screen asked for the code that is open now, or Apple did.
	var news: String?
	/// Why the last thing somebody did here did not work.
	var error: String?
	/// Something for this code is on its way, from the press until the answer. Until then nothing else is sent for it.
	var work: Work?
	/// The computer that has it.
	var pairing: HelperViewModel.PairingIdentity?

	struct Work: Equatable {
		enum Kind { case checksCode, asksForCode }
		let kind: Kind
		private let id = UUID()
		init(_ kind: Kind) { self.kind = kind }
	}

	/// People type the same address with other capitals.
	static func key(of appleId: String) -> String { appleId.lowercased() }
	var id: String { Self.key(of: appleId) }

	/// What has to be typed. What was typed for the one before does not work any more.
	struct Code: Equatable, Decodable {
		let requestId: String?
		let codesSent: Int?

		private enum CodingKeys: String, CodingKey {
			case requestId = "id"
			case codesSent
		}

		/// What to say when this one has taken the place of another.
		func news(after before: Code) -> String? {
			guard self != before else { return nil }
			return requestId == before.requestId ? "Apple sent a new code." : "Apple sent another code. Enter that one."
		}
	}
	var code: Code { Code(requestId: requestId, codesSent: codesSent) }

	/// The code belongs to the account it was asked for, however its address is spelled.
	func isFor(_ appleId: String) -> Bool {
		self.appleId.caseInsensitiveCompare(appleId) == .orderedSame
	}

	/// Takes over what the computer last said about the request.
	func updated(with request: HelperAppleAuthPayloadDTO) -> PendingAppleAuthContext {
		var next = self
		next.requestId = request.id
		next.msLeft = request.msLeft
		next.codesSent = request.codesSent
		next.trustedPhoneNumbers = request.trustedPhoneNumbers ?? []
		next.codeHint = request.codeHint
		next.codeProblem = request.codeProblem
		return next
	}

	/// Whether the sheet has something new to say. How much time is left is no news.
	func saysMore(than before: PendingAppleAuthContext) -> Bool {
		code != before.code || codeHint != before.codeHint || codeProblem != before.codeProblem
	}
}

/// Somebody waits on this phone for another code: after which one, and what stood in the field when they pressed.
struct AppleCodePress {
	let on: PendingAppleAuthContext.Code
	let typed: String

	/// What stays in the field when another code is there. While somebody waits here for it they can have typed it
	/// already, so only what stood there when they pressed goes.
	static func left(of typed: String, from before: PendingAppleAuthContext.Code, to now: PendingAppleAuthContext.Code, after press: AppleCodePress?) -> String {
		guard before != now else { return typed }
		if let press, press.on == before, press.typed != typed { return typed }
		return ""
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
