import Foundation

struct DailyOperationsTargetDTO: Decodable, Equatable {
    let kind: String
    let jobId: String?
    let installedAppId: String?
}

struct DailyOperationsActionDTO: Decodable, Identifiable {
    let id: String
    let title: String
    let detail: String
    let action: String
    let tone: String
    let target: DailyOperationsTargetDTO
}

struct DailyOperationDTO: Decodable, Identifiable {
    let jobId: String
    let title: String
    let detail: String
    let status: String
    let operation: String
    let revision: Int
    let currentStep: String?
    let appName: String
    let deviceName: String
    let updatedAt: String
    let eligibleCommands: [String]
    let target: DailyOperationsTargetDTO

    var id: String { jobId }
    var outcome: String? = nil
    var outcomeReason: String? = nil
}

struct DailyOperationsExpiryDTO: Decodable, Identifiable {
    let installedAppId: String
    let appName: String
    let deviceName: String
    let expiresAt: String
    let daysRemaining: Int
    let expired: Bool
    let recoveryInFlight: Bool
    let target: DailyOperationsTargetDTO
    var certificateEnded: Bool? = nil

    var id: String { installedAppId }
}

struct DailyOperationsQuotaDTO: Decodable, Identifiable {
    let accountId: String
    let used: Int
    let limit: Int
    let ratio: Double
    let tone: String
    let target: DailyOperationsTargetDTO

    var id: String { accountId }
}

struct DailyOperationsReadinessIssueDTO: Decodable, Identifiable {
    let code: String
    let title: String
    let target: DailyOperationsTargetDTO

    var id: String { code }
}

struct DailyOperationsFleetDTO: Decodable {
    struct Accounts: Decodable {
        let active: Int
        let total: Int
    }

    struct Devices: Decodable {
        let online: Int
        let detected: Int
        let paired: Int
        let managed: Int
    }

    struct Apps: Decodable {
        let active: Int
        let total: Int
    }

    struct Library: Decodable {
        let total: Int
    }

    let accounts: Accounts
    let devices: Devices
    let apps: Apps
    let library: Library
}

struct DailyOperationsReadinessDTO: Decodable {
    let status: String
    let issues: [DailyOperationsReadinessIssueDTO]
    let helperPairing: String
}

struct DailyOperationsSnapshotDTO: Decodable {
    let schemaVersion: Int
    let jobCommandPreconditionVersion: Int?
    let generatedAt: String
    let headline: String
    let summary: String
    let actions: [DailyOperationsActionDTO]
    let operations: [DailyOperationDTO]
    let expiryPressure: [DailyOperationsExpiryDTO]
    let expiryHorizonDays: Int
    let quotaPressure: [DailyOperationsQuotaDTO]
    let quotaAvailability: String
    let recentOutcomes: [DailyOperationDTO]
    let fleet: DailyOperationsFleetDTO
    let readiness: DailyOperationsReadinessDTO
    var renewalWindowMs: Double? = nil
    /// The computer's words for what the apps that are due wait for. An older one does not send them.
    var dueNextSteps: [String]? = nil

    /// How long before its end an app is due. An older computer only says it in whole days.
    var renewalWindow: TimeInterval {
        renewalWindowMs.map { $0 / 1_000 } ?? TimeInterval(expiryHorizonDays) * 86_400
    }

    /// Exactly as it is set on the computer: "2 days", "25 hours", "1 hour 30 minutes".
    var renewalWindowText: String {
        func count(_ amount: Int, _ unit: String) -> String { "\(amount) \(unit)\(amount == 1 ? "" : "s")" }
        let minutes = Int((renewalWindow / 60).rounded())
        let hours = minutes / 60
        if minutes % 60 > 0 {
            return ((hours > 0 ? [count(hours, "hour")] : []) + [count(minutes % 60, "minute")]).joined(separator: " ")
        }
        return hours > 0 && hours % 24 == 0 ? count(hours / 24, "day") : count(hours, "hour")
    }
}

enum InstallJobRevisionCollection {
    static func merging(
        current: [String: InstallJobDetailDTO],
        incoming: [InstallJobDetailDTO]
    ) -> [String: InstallJobDetailDTO] {
        var result = current
        for job in incoming {
            let existing = result[job.id]
            if InstallJobSnapshotOrdering.shouldAccept(current: existing, incoming: job) {
                result[job.id] = job
            }
        }
        return result
    }
}
