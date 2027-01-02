import Foundation

struct HelperStatusResponse: Decodable {
    let ok: Bool
    let now: String
    let mode: String
    let scheduler: SchedulerSnapshotDTO
    let installs: [InstallCardDTO]
    let devices: [DeviceDTO]
    let helperArtifact: HelperArtifactDTO
}

struct APIEnvelope<T: Decodable>: Decodable {
    let ok: Bool
    let data: T?
    let error: String?
    /// Beside the data: what did not work on the way. Only for a question that goes to Apple.
    let problem: String?
}

struct PairResponse: Decodable {
    let token: String
    let backendUrl: String?
    let apiBasePath: String?
    let serverName: String?
    let serverVersion: String?
}

struct HelperConfigDTO: Decodable {
    struct CapabilitiesDTO: Decodable {
        let pairingCode: Bool
        let sourceImport: Bool
        let installEvents: Bool
        let inline2FA: Bool
    }

    struct FreeAccountLimitsDTO: Decodable {
        let maxActiveApps: Int
        let maxNewAppIdsPerWeek: Int
        let certValidityDays: Int
    }

    struct FreeAccountUsageDTO: Decodable {
        let activeSlotsUsed: Int?
        let weeklyAppIdsUsedByAccount: [String: Int]?
    }

    let serverName: String?
    let serverVersion: String?
    var schedulerEnabled: Bool
    let schedulerCheckIntervalMs: Int
    let capabilities: CapabilitiesDTO?
    let freeAccountLimits: FreeAccountLimitsDTO?
    let freeAccountUsage: FreeAccountUsageDTO?
    let sourceFeeds: [SourceFeedDTO]
}

struct SourceFeedDTO: Decodable, Identifiable {
    let id: String
    let name: String
    let url: String
    let enabled: Bool
}

struct HelperSourceDTO: Decodable, Identifiable {
    let id: String
    let name: String
    let url: String
    let identifier: String?
    let iconURL: String?
    let enabled: Bool
    let isBuiltIn: Bool
    let appCount: Int
    let lastFetchedAt: String?
    let createdAt: String
    let cachedManifest: SourceManifestDTO?
}

struct AccountDTO: Decodable, Identifiable, Equatable {
    let id: String
    let appleId: String
    let teamId: String
    let teamName: String
    let accountType: String
    let status: String
    let lastAuthAt: String?
    let createdAt: String?
    /// Why it waits for its owner, in the computer's words. An older one says nothing.
    var waitsBecause: String? = nil
    /// What its owner has to do. An older computer does not say that.
    var needs: String? = nil

    enum SignInWay {
        /// The computer tries again with what it has saved.
        case saved
        /// What is saved cannot work, so there has to be something to type.
        case form
        /// Only there its owner can say that the account is not locked at Apple.
        case onComputer
    }

    var signInWay: SignInWay {
        switch needs ?? status {
        case "unlock", "locked": return .onComputer
        case "password", "session_expired": return .form
        default: return .saved
        }
    }

    /// Only the computer can be told that a locked account is unlocked, so the phone says where to go on.
    var whyItWaits: String? {
        if status == "locked" { return RenewalStop.unlock.instruction }
        guard let waitsBecause, !waitsBecause.isEmpty else { return nil }
        return signInWay == .onComputer ? "\(waitsBecause) Then go on at your computer." : waitsBecause
    }

    /// When to sign in again with what is saved does not help: what does.
    var saysWhatElseHelps: String? { signInWay == .saved ? nil : whyItWaits }

    /// "Personal Team · Free". Without the type while SideLink does not know it.
    var teamText: String {
        switch accountType {
        case "free": return "\(teamName) · Free"
        case "paid": return "\(teamName) · Paid"
        default: return teamName
        }
    }

    var statusText: String {
        switch status {
        case "active": return "Signed in"
        case "requires_2fa": return "Needs a code"
        // An older computer meant a sign-in that had ended.
        case "session_expired": return needs == nil ? "Sign in again" : "Password refused"
        case "locked": return "Locked"
        case "unauthenticated": return "Not signed in"
        default: return "Unknown"
        }
    }
}

/// Whether a code can still be entered. Without a request it is over, maybe because somebody has signed in with it.
struct AppleCodeStateDTO: Decodable {
    let request: HelperAppleAuthPayloadDTO?
    let isSignedIn: Bool
}

struct HelperAppleAuthPayloadDTO: Decodable {
    let requires2FA: Bool?
    let authType: String?
    let trustedPhoneNumbers: [AppleTrustedPhoneNumberDTO]?
    let id: String?
    let appleId: String?
    let teamId: String?
    let teamName: String?
    let accountType: String?
    let status: String?
    let lastAuthAt: String?
    let createdAt: String?
    /// Where to look for the code and why none was sent, in the computer's words. An older one says neither.
    var codeHint: String? = nil
    var codeProblem: String? = nil
    var msLeft: Int? = nil
    /// Grows with each code Apple sends for this request.
    var codesSent: Int? = nil

    var account: AccountDTO? {
        guard let id,
              let appleId,
              let teamId,
              let teamName,
              let accountType,
              let status
        else {
            return nil
        }

        return AccountDTO(
            id: id,
            appleId: appleId,
            teamId: teamId,
            teamName: teamName,
            accountType: accountType,
            status: status,
            lastAuthAt: lastAuthAt,
            createdAt: createdAt
        )
    }
}

struct AppleTrustedPhoneNumberDTO: Decodable, Identifiable {
    let id: Int
    let numberWithDialCode: String
}

struct IpaArtifactDTO: Decodable, Identifiable {
    let id: String
    let originalName: String
    let bundleName: String
    let bundleId: String
    let bundleVersion: String?
    let bundleShortVersion: String
    let fileSize: Double?
    let minOsVersion: String?
    let iconData: String?
    let entitlements: [String: AnyCodable]?
    let extensions: [IpaExtensionDTO]?
    let warnings: [String]
    let uploadedAt: String?
}

struct IpaExtensionDTO: Decodable, Identifiable {
    let bundleId: String
    let name: String
    var id: String { bundleId }
}

/// Type-erased Codable wrapper for mixed JSON values (entitlements).
///
/// An earlier version coerced unrecognised shapes silently to `NSNull`, which
/// meant a malformed (or intentionally adversarial) server manifest could hide
/// dangerous entitlements from the UI: the decode would succeed with a `NULL`
/// in place of the actual value and the user would never see the entitlement
/// listed. Now an unknown shape throws a `DataCorrupted` error so the caller
/// can surface a clear "manifest is malformed" warning instead.
struct AnyCodable: Decodable {
    let value: Any

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            value = NSNull()
        } else if let b = try? container.decode(Bool.self) {
            value = b
        } else if let i = try? container.decode(Int.self) {
            value = i
        } else if let d = try? container.decode(Double.self) {
            value = d
        } else if let s = try? container.decode(String.self) {
            value = s
        } else if let a = try? container.decode([AnyCodable].self) {
            value = a.map(\.value)
        } else if let dict = try? container.decode([String: AnyCodable].self) {
            value = dict.mapValues(\.value)
        } else {
            throw DecodingError.dataCorruptedError(
                in: container,
                debugDescription: "AnyCodable encountered an unsupported JSON shape. Refusing to coerce to null — a malformed manifest must not hide entitlements from the user."
            )
        }
    }
}

struct SchedulerSnapshotDTO: Decodable {
    let running: Bool
    let simulatedNow: String
    let autoRefreshThresholdHours: Double
}

struct InstallCardDTO: Decodable, Identifiable {
    let id: String
    let deviceId: String
    let kind: String
    let label: String
    let bundleId: String
    let health: String
    let expiresAt: String
    let refreshCount: Int
    let autoRefresh: AutoRefreshDTO
}

struct InstalledAppDTO: Decodable, Identifiable {
    let id: String
    let status: String?
    let bundleId: String
    let originalBundleId: String
    let appName: String?
    let appVersion: String?
    let deviceUdid: String
    let accountId: String
    let installedAt: String
    let expiresAt: String
    let refreshCount: Int
    let lastRefreshAt: String?
    var renewalRepairRequired: Bool? = nil
    var sourceFileMissing: Bool? = nil
    /// Set when SideLink can never sign the same app again. The reason is for the computer to word, so one that is
    /// not known here counts too.
    var mustInstallAgain: String? = nil
    var installAgainText: String? = nil
    /// An older SideLink on the computer saved only the build, and then nobody knows the version.
    var installedBuild: String? = nil
    var certificateEndedAt: String? = nil

    var isActive: Bool { (status ?? "active") != "deactivated" }

    /// Without its certificate an app may not open, however many days are left.
    var mayNotOpen: Bool { certificateEndedAt != nil }

    var versionText: String? {
        if let appVersion, !appVersion.isEmpty { return "v\(appVersion)" }
        return installedBuild.map { "Build \($0), version unknown" }
    }

    func isApp(_ otherBundleId: String) -> Bool {
        bundleId == otherBundleId || originalBundleId == otherBundleId
    }

    var renewalStop: RenewalStop? {
        if mustInstallAgain != nil { return .installAgain }
        guard renewalRepairRequired == true else { return nil }
        return sourceFileMissing == true ? .missingFile : .review
    }

    func instruction(for stop: RenewalStop) -> String {
        stop == .installAgain ? installAgainText ?? stop.instruction : stop.instruction
    }

    func deactivationQuestion(on device: String) -> String {
        let later = renewalStop == .installAgain
            ? "SideLink cannot put this app back later. It can only be installed again, without its data."
            : "SideLink keeps the install settings, so you can put the app back later, but not its data."
        return "Take \(appName ?? originalBundleId) off \(device)? The app and the data in it are deleted there. \(later)"
    }

    func stopTrackingQuestion(on device: String) -> String {
        let name = appName ?? originalBundleId
        return isActive
            ? "Stop tracking \(name) on \(device)? SideLink deletes its install settings and no longer renews it. The app stays there and stops opening when it expires."
            : "Delete the saved install settings of \(name) for \(device)? The app is not there now\(renewalStop == .installAgain ? "." : ", and SideLink can then no longer put it back.")"
    }

    func ends(within seconds: TimeInterval, of now: Date = Date()) -> Bool {
        guard let end = SidelinkDateFormatting.parse(expiresAt) else { return false }
        return end.timeIntervalSince(now) <= seconds
    }
}

/// Why SideLink cannot renew an app until its owner does something.
enum RenewalStop: CaseIterable {
    case review
    case missingFile
    case certificate
    case unlock
    case signIn
    case installAgain

    var instruction: String {
        switch self {
        case .review:
            return "On your computer, open SideLink, go to Apps and choose Review renewal settings."
        case .missingFile:
            return "SideLink no longer has the file. On your computer, open SideLink, go to Library and upload the same file again."
        case .certificate:
            return "On your computer, open SideLink, go to Apple Account and replace the certificate."
        case .unlock:
            return "Apple has locked your Apple Account. Unlock it at iforgot.apple.com and wait about ten minutes. Then sign in on your computer."
        case .signIn:
            return "Sign in to Apple again, in Settings here or on your computer."
        case .installAgain:
            return "SideLink cannot renew this app. You can install it again from Library, but the new app starts without its data."
        }
    }
}

struct HelperLogEntryDTO: Decodable, Identifiable {
    let id: String
    let level: String
    let code: String
    let message: String
    let at: String

    var levelText: String {
        switch level.lowercased() {
        case "error": return "Error"
        case "warn": return "Warning"
        case "debug": return "Detail"
        default: return "Info"
        }
    }
}

struct HelperAppIdDTO: Decodable, Identifiable {
    let id: String
    let accountId: String
    let teamId: String
    let bundleId: String
    let name: String
    let originalBundleId: String
    let createdAt: String
    let accountAppleId: String?
    let teamName: String?
    /// The installed app that needs this App ID. The computer refuses to delete it then.
    var usedBy: String? = nil
    /// Nil when an older computer does not say.
    var inUse: Bool? = nil
}

struct HelperAppIdUsageDTO: Decodable, Identifiable {
    let accountId: String
    let appleId: String
    let teamId: String
    let weeklyCreated: Int
    /// Only for an Apple ID known to be free. An older SideLink does not send it.
    let weeklyLimit: Int?

    var id: String { accountId }
}

struct HelperCertificateDTO: Decodable, Identifiable {
    enum Health {
        case valid, expiring, notSeen, expired, revoked

        var text: String {
            switch self {
            case .valid: return "Valid"
            case .expiring: return "Ends soon"
            case .notSeen: return "Not seen at Apple"
            case .expired: return "Expired"
            case .revoked: return "Ended early"
            }
        }
    }

    let id: String
    let accountId: String
    let teamId: String
    let serialNumber: String
    let commonName: String
    let expiresAt: String
    let revokedAt: String?
    let createdAt: String
    let accountAppleId: String?
    let teamName: String?
    /// SideLink cannot see it at Apple and asks to replace it. No proof that it has ended. An older computer does not say.
    var notSeenSince: String? = nil

    /// The same number as CERTIFICATE_ENDS_SOON_DAYS on the computer.
    static let endsSoonDays = 7

    /// A revoked certificate is over, whatever its date says. The date only counts while Apple has it.
    func health(at now: Date = Date()) -> Health {
        if revokedAt != nil { return .revoked }
        guard let end = SidelinkDateFormatting.parse(expiresAt), end > now else { return .expired }
        if notSeenSince != nil { return .notSeen }
        return end.timeIntervalSince(now) <= Double(Self.endsSoonDays) * 86_400 ? .expiring : .valid
    }
}

struct TrustedSourceDTO: Decodable, Identifiable {
    let id: String
    let name: String
    let url: String
    let iconURL: String?
    let description: String?
}

struct UnmanagedDeviceAppDTO: Decodable, Identifiable {
    let bundleId: String
    let name: String

    var id: String { bundleId }
}

struct DeviceAppInventoryDTO: Decodable {
    let managed: [InstalledAppDTO]
    let unmanaged: [UnmanagedDeviceAppDTO]
}

struct RefreshAllResponseDTO: Decodable {
    let triggered: Int
    let alreadyRunning: Int?
    let skipped: Int
    var needsReview: Int? = nil
    let errors: [String]
}

struct AutoRefreshDTO: Decodable {
    let nextAttemptAt: String
    let retryCount: Int
    let lastFailureReason: String?
    let lastSuccessAt: String?
}

struct DeviceDTO: Decodable, Identifiable {
    let id: String
    let name: String
    let connection: String
    let transport: String
    let networkName: String?
    let iosVersion: String?
    let productType: String?
    let model: String?

    private enum CodingKeys: String, CodingKey {
        case id
        case udid
        case name
        case connection
        case transport
        case networkName
        case iosVersion
        case productType
        case model
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let decodedId = try container.decodeIfPresent(String.self, forKey: .id)
            ?? container.decodeIfPresent(String.self, forKey: .udid)
        guard let id = decodedId, !id.isEmpty else {
            throw DecodingError.keyNotFound(
                CodingKeys.id,
                DecodingError.Context(codingPath: decoder.codingPath, debugDescription: "Device payload is missing id/udid")
            )
        }

        self.id = id
        self.name = try container.decodeIfPresent(String.self, forKey: .name) ?? "Unnamed device"
        self.connection = try container.decodeIfPresent(String.self, forKey: .connection) ?? "unknown"
        self.transport = try container.decodeIfPresent(String.self, forKey: .transport) ?? "unknown"
        self.networkName = try container.decodeIfPresent(String.self, forKey: .networkName)
        self.iosVersion = try container.decodeIfPresent(String.self, forKey: .iosVersion)
        self.productType = try container.decodeIfPresent(String.self, forKey: .productType)
        self.model = try container.decodeIfPresent(String.self, forKey: .model)
    }
}

struct HelperArtifactDTO: Decodable {
    let available: Bool
    let message: String?
}

struct DiscoveryBroadcastDTO: Decodable {
    let service: String?
    let type: String
    let version: Int
    let name: String
    let port: Int
    let addresses: [String]
    let apiBasePath: String?
    let timestamp: String
}

struct AutoRefreshStateDTO: Decodable, Identifiable {
    let installedAppId: String
    let bundleId: String
    let appName: String
    let deviceUdid: String
    let expiresAt: String
    let isExpired: Bool
    let needsRefresh: Bool
    let msUntilExpiry: Double
    let refreshInProgress: Bool
    let lastRefreshAt: String?
    let lastError: String?
    /// What holds a due renewal up, and the computer's words for what happens next.
    var waitsFor: String? = nil
    var nextStep: String? = nil
    /// When that is possible, if it is not now.
    var nextTryAt: String? = nil
    /// Due, also while automatic renewal is off and `needsRefresh` is false for that reason.
    var isDue: Bool? = nil
    var automaticRenewal: Bool? = nil
    var mayRenewInBackground: Bool? = nil

    var id: String { installedAppId }

    /// The waits that only a person can end. The others end by themselves.
    var stop: RenewalStop? {
        switch waitsFor {
        case "certificate": return .certificate
        case "unlock": return .unlock
        case "sign-in": return .signIn
        default: return nil
        }
    }

    /// Nobody pressed a button for a renewal in the background, so the computer decides.
    /// For an older one that does not say, its own wait stands.
    var asksInBackground: Bool {
        mayRenewInBackground ?? (needsRefresh && !refreshInProgress && waitsFor == nil)
    }
}

extension InstalledAppDTO {
    /// How often it was renewed. Nothing for an app that never was.
    var renewalsText: String? {
        switch refreshCount {
        case ..<1: return nil
        case 1: return "Renewed once"
        default: return "Renewed \(refreshCount) times"
        }
    }

    /// What its card says about the renewal, once: what its owner has to do, with the way there, else the computer's words for what happens next.
    func renewalWords(_ state: AutoRefreshStateDTO?) -> String? {
        // Only the computer knows from when on somebody can sign in, and its words say it.
        if renewalStop == nil, state?.stop == .signIn, state?.nextTryAt != nil { return state?.nextStep }
        return (renewalStop ?? state?.stop).map(instruction) ?? state?.nextStep
    }
}

extension [AutoRefreshStateDTO] {
    /// Two phones can have the same app, each with its own dates.
    func state(of install: InstalledAppDTO) -> AutoRefreshStateDTO? {
        first { $0.installedAppId == install.id }
    }
}

struct SourceManifestDTO: Decodable {
    let name: String
    let identifier: String?
    let subtitle: String?
    let description: String?
    let iconURL: String?
    let headerURL: String?
    let website: String?
    let tintColor: String?
    let sourceURL: String?
    let patreonURL: String?
    let featuredApps: [String]?
    let news: [SourceNewsDTO]?
    let apps: [SourceAppDTO]
}

private struct SourceNamedValueDTO: Decodable {
    let name: String
    let usageDescription: String?
}

struct SourceNewsDTO: Decodable, Identifiable {
    let identifier: String?
    let title: String
    let caption: String?
    let date: String?
    let tintColor: String?
    let imageURL: String?
    let notify: Bool?
    let url: String?
    let appID: String?

    var id: String { identifier ?? title }
}

struct SourceAppDTO: Decodable, Identifiable {
    let name: String
    let bundleIdentifier: String
    let developerName: String?
    let subtitle: String?
    let version: String?
    let versionDate: String?
    let versionDescription: String?
    let downloadURL: String?
    let localizedDescription: String?
    let iconURL: String?
    let tintColor: String?
    let category: String?
    let screenshots: SourceScreenshotsDTO?
    let versions: [SourceAppVersionDTO]?
    let appPermissions: SourceAppPermissionsDTO?
    let patreon: SourceAppPatreonDTO?
    let size: Double?

    /// The version and the file always come from the same place, as on the computer. The fields of the app itself are
    /// from before `versions` and count without it.
    private var offered: (version: String?, downloadURL: String?) {
        if let first = versions?.first, !first.downloadURL.isEmpty { return (first.version, first.downloadURL) }
        return (version, downloadURL)
    }

    var primaryDownloadURL: String { offered.downloadURL ?? "" }

    var newestVersion: String? { offered.version.flatMap { $0.isEmpty ? nil : $0 } }

    var displayVersion: String { newestVersion ?? "Unknown" }

    /// A source writes one of AltStore's short names. Anything else is its own word and stays.
    var categoryText: String? {
        switch category {
        case nil, "": return nil
        case "developer": return "Developer"
        case "entertainment": return "Entertainment"
        case "games": return "Games"
        case "lifestyle": return "Lifestyle"
        case "photo-video": return "Photo & Video"
        case "social": return "Social"
        case "utilities": return "Utilities"
        case "other": return "Other"
        default: return category
        }
    }

    var id: String { "\(bundleIdentifier)-\(primaryDownloadURL)" }
}

struct SourceScreenshotsDTO: Decodable {
    let iphone: [SourceScreenshotDTO]?
    let ipad: [SourceScreenshotDTO]?

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()

        if let grouped = try? container.decode([String: [SourceScreenshotDTO]].self) {
            iphone = grouped["iphone"]
            ipad = grouped["ipad"]
            return
        }

        if let flat = try? container.decode([SourceScreenshotDTO].self) {
            iphone = flat
            ipad = nil
            return
        }

        iphone = nil
        ipad = nil
    }
}

struct SourceScreenshotDTO: Decodable, Identifiable {
    let imageURL: String
    let width: Int?
    let height: Int?

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let url = try? container.decode(String.self) {
            imageURL = url
            width = nil
            height = nil
            return
        }

        let object = try decoder.container(keyedBy: CodingKeys.self)
        imageURL = try object.decode(String.self, forKey: .imageURL)
        width = try object.decodeIfPresent(Int.self, forKey: .width)
        height = try object.decodeIfPresent(Int.self, forKey: .height)
    }

    private enum CodingKeys: String, CodingKey {
        case imageURL
        case width
        case height
    }

    var id: String { imageURL }
}

struct SourceAppVersionDTO: Decodable, Identifiable {
    let version: String
    let buildVersion: String?
    let marketingVersion: String?
    let date: String?
    let localizedDescription: String?
    let downloadURL: String
    let size: Double?
    let minOSVersion: String?
    let maxOSVersion: String?

    var id: String { "\(version)-\(downloadURL)" }
}

struct SourceAppPermissionsDTO: Decodable {
    let entitlements: [String]?
    let privacy: [String: String]?

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        entitlements = Self.decodeEntitlements(from: container)
        privacy = Self.decodePrivacy(from: container)
    }

    private enum CodingKeys: String, CodingKey {
        case entitlements
        case privacy
    }

    private static func decodeEntitlements(from container: KeyedDecodingContainer<CodingKeys>) -> [String]? {
        if let direct = try? container.decodeIfPresent([String].self, forKey: .entitlements) {
            return direct
        }

        if let named = try? container.decodeIfPresent([SourceNamedValueDTO].self, forKey: .entitlements) {
            return named.map(\.name)
        }

        return nil
    }

    private static func decodePrivacy(from container: KeyedDecodingContainer<CodingKeys>) -> [String: String]? {
        if let direct = try? container.decodeIfPresent([String: String].self, forKey: .privacy) {
            return direct
        }

        if let list = try? container.decodeIfPresent([String].self, forKey: .privacy) {
            return list.reduce(into: [String: String]()) { partialResult, entry in
                let parts = entry.split(separator: ":", maxSplits: 1).map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }
                guard let key = parts.first, !key.isEmpty else { return }
                partialResult[key] = parts.count > 1 ? parts[1] : ""
            }
        }

        if let named = try? container.decodeIfPresent([SourceNamedValueDTO].self, forKey: .privacy) {
            return named.reduce(into: [String: String]()) { partialResult, entry in
                partialResult[entry.name] = entry.usageDescription ?? ""
            }
        }

        return nil
    }
}

struct SourceAppPatreonDTO: Decodable {
    let pledge: Int?
    let currency: String?
    let benefit: String?
    let tiers: [String]?
}
