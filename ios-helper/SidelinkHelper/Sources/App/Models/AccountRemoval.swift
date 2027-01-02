import Foundation

/// What goes for good with an Apple Account, in the words of the computer.
struct AccountRemovalDTO: Decodable {
    let message: String
    let losses: [String]
}

/// The question before it goes.
struct AccountRemoval: Identifiable {
    let account: AccountDTO
    let message: String
    let losses: [String]

    var id: String { account.id }

    init(_ account: AccountDTO, _ said: AccountRemovalDTO) {
        self.account = account
        message = said.message
        losses = said.losses
    }

    /// An older computer cannot say which apps this is about.
    init(unknownFor account: AccountDTO) {
        self.account = account
        message = "Remove \(account.appleId)? SideLink on your computer is too old to say which apps were installed with it. They work until they expire, and SideLink can no longer renew them. Signing in again does not bring back what is below."
        losses = [
            "The install settings of all apps that were installed with it",
            "Everything in Activity that was done with this Apple Account",
            "Its saved password, certificates and App IDs in SideLink",
        ]
    }
}
