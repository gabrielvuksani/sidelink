import Foundation

/// The addresses of the computer that SideLink 0.8 does not have. An answer from one of them says how old SideLink there
/// is. An answer from any other address is the same from both, so it says nothing about that.
/// `tests/phone-addresses.test.ts` compares this list with what the computer has.
enum NewerAddresses {
    static let all = [
        "GET today",
        "GET jobs/by-key/*",
        "POST jobs/*/commands/cancel",
        "POST jobs/*/commands/2fa",
        "POST automatic-renewal",
        "POST apple/2fa/resend",
        "GET apple/accounts/*/removal",
    ]

    static func contains(_ request: URLRequest) -> Bool {
        guard let path = request.url?.path, let start = path.range(of: "/api/helper/") else { return false }
        let asked = path[start.upperBound...].split(separator: "/")
        return all.contains { address in
            let parts = address.split(separator: " ")
            let known = parts[1].split(separator: "/")
            return parts[0] == request.httpMethod ?? "GET" && known.count == asked.count
                && zip(known, asked).allSatisfy { $0 == "*" || $0 == $1 }
        }
    }

    /// Nil when it says nothing. A 404 with another code is about a thing that is gone, and not about the address.
    static func isMissing(status: Int, code: String?) -> Bool? {
        switch status {
        case 200 ... 299: return false
        case 404 where code == nil || code == "UNKNOWN_ADDRESS": return true
        default: return nil
        }
    }
}
