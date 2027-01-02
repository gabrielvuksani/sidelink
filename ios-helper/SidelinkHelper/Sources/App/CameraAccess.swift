import AVFoundation
import VisionKit

/// Whether the QR code can be scanned. The 6-digit code works without any of this.
struct CameraAccess {
    enum Answer: Equatable {
        case ready
        case notAllowed
        case unavailable
    }

    var status: () -> AVAuthorizationStatus = { AVCaptureDevice.authorizationStatus(for: .video) }
    var request: () async -> Bool = { await AVCaptureDevice.requestAccess(for: .video) }
    /// Only true once the camera is allowed.
    var isAvailable: @MainActor () -> Bool = { DataScannerViewController.isAvailable }

    /// Asks the first time, which is when somebody wants to scan.
    @MainActor
    func ask() async -> Answer {
        var isAllowed = status() == .authorized
        if status() == .notDetermined { isAllowed = await request() }
        guard isAllowed else { return .notAllowed }
        return isAvailable() ? .ready : .unavailable
    }
}
