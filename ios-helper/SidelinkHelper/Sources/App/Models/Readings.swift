import Foundation

/// Everything the phone has read from its computer. Another computer starts with a new one, and a late answer of
/// the one before has nothing to go to.
@MainActor
struct Readings {
    struct AppIds {
        var ids: [HelperAppIdDTO] = []
        var usage: [HelperAppIdUsageDTO] = []
    }

    struct Sources {
        var catalogs: [SourceCatalog] = []
        var failures: [FailedSource] = []

        /// Sources that all failed are no proof that there are none.
        var problem: String? { catalogs.isEmpty ? failures.first.map { "\($0.name ?? $0.url): \($0.problem)" } : nil }

        mutating func remove(_ url: String) {
            catalogs.removeAll { SidelinkSourceURLUtil.normalized($0.sourceURL) == url }
            failures.removeAll { SidelinkSourceURLUtil.normalized($0.url) == url }
        }
    }

    var status = Load<HelperStatusResponse?>(nil)
    var config = Load<HelperConfigDTO?>(nil)
    var accounts = Load<[AccountDTO]>([])
    var devices = Load<[DeviceDTO]>([])
    var files = Load<[IpaArtifactDTO]>([])
    var apps = Load<[InstalledAppDTO]>([])
    var otherApps = Load<[UnmanagedDeviceAppDTO]>([])
    var renewals = Load<[AutoRefreshStateDTO]>([])
    var sources = Load(Sources())
    var trustedSources = Load(HelperViewModel.bundledTrustedSources)
    var appIds = Load(AppIds())
    var certificates = Load<[HelperCertificateDTO]>([])
    var logs = Load<[HelperLogEntryDTO]>([])
    /// When the list of tasks came last. The tasks themselves go by their revisions.
    var activity = Load<Date?>(nil)
    private var taskLogs: [String: Load<[InstallJobLogDTO]>] = [:]

    subscript(taskLog jobId: String) -> Load<[InstallJobLogDTO]> {
        get { taskLogs[jobId] ?? Load([]) }
        set { taskLogs[jobId] = newValue }
    }

    func state(of thing: LoadedThing) -> LoadState {
        switch thing {
        case .accounts: return accounts.state
        case .devices: return devices.state
        case .files: return files.state
        case .apps: return apps.state
        case .otherApps: return otherApps.state
        case .renewals: return renewals.state
        case .sources: return sources.state
        case .trustedSources: return trustedSources.state
        case .activity: return activity.state
        case .logs: return logs.state
        case .appIds: return appIds.state
        case .certificates: return certificates.state
        case .taskLog(let jobId): return self[taskLog: jobId].state
        }
    }

    /// What a full look would have read after the part that failed.
    mutating func missed(_ why: String, since start: UInt64) {
        accounts.missed(why, since: start)
        devices.missed(why, since: start)
        files.missed(why, since: start)
        apps.missed(why, since: start)
        otherApps.missed(why, since: start)
        renewals.missed(why, since: start)
        sources.missed(why, since: start)
        trustedSources.missed(why, since: start)
        appIds.missed(why, since: start)
    }
}
