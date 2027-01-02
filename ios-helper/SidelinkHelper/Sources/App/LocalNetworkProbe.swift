import Foundation
import Network

protocol LocalNetworkProbing: AnyObject {
    func cancel()
}

/// Looks for SideLink on the network, which makes iOS ask whether it may. iOS has no way to read the answer:
/// it refuses, or something is found, or it stays silent.
final class LocalNetworkProbe: LocalNetworkProbing {
    enum Answer {
        case found
        case denied
        case failed
    }

    private let browser: NWBrowser
    private let multicast = NWConnection(host: "224.0.0.251", port: 5353, using: .udp)

    init(onAnswer: @escaping @Sendable (Answer) -> Void) {
        let parameters = NWParameters()
        parameters.includePeerToPeer = true
        browser = NWBrowser(for: .bonjour(type: "_sidelink._tcp", domain: nil), using: parameters)
        browser.stateUpdateHandler = { state in
            switch state {
            case .waiting(let error) where Self.isPolicyDenied(error): onAnswer(.denied)
            case .failed(let error): onAnswer(Self.isPolicyDenied(error) ? .denied : .failed)
            // Ready is no answer yet, and without a network it waits.
            default: break
            }
        }
        browser.browseResultsChangedHandler = { results, _ in
            if !results.isEmpty { onAnswer(.found) }
        }
        browser.start(queue: DispatchQueue(label: "com.sidelink.permissions.local-network", qos: .userInitiated))
        askByMulticast()
    }

    func cancel() {
        browser.cancel()
        multicast.cancel()
    }

    /// The browser alone does not always bring up the question on the first launch. A small packet to everybody does.
    private func askByMulticast() {
        multicast.stateUpdateHandler = { [multicast] state in
            guard case .ready = state else { return }
            multicast.send(content: Data([0]), completion: .contentProcessed { _ in multicast.cancel() })
        }
        multicast.start(queue: .global(qos: .userInitiated))
    }

    private static func isPolicyDenied(_ error: NWError) -> Bool {
        String(describing: error).lowercased().contains("denied")
    }
}
