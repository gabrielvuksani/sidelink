import XCTest
@testable import SidelinkHelper

/// An app file can be 2 GB. It goes to the computer from the disk and never lies in memory as a whole.
final class AppFileUploadTests: XCTestCase {
    private actor Receiver {
        private(set) var body: Data?
        private(set) var size = 0
        private(set) var place: URL?
        private(set) var hadBodyInMemory = false
        let fails: Bool

        init(fails: Bool = false) { self.fails = fails }

        func receive(_ request: URLRequest, _ file: URL) throws -> (Data, URLResponse) {
            hadBodyInMemory = request.httpBody != nil
            place = file
            size = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
            if size < 1_000_000 { body = try Data(contentsOf: file) }
            if fails { throw URLError(.networkConnectionLost) }
            return (Data(#"{"ok":true,"data":\#(StandInComputer.file("new"))}"#.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
    }

    private func makeFile(named name: String = "My \"App\".ipa", bytes: UInt64) throws -> URL {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: folder) }
        let file = folder.appendingPathComponent(name)
        try Data("first".utf8).write(to: file)
        let handle = try FileHandle(forWritingTo: file)
        try handle.truncate(atOffset: bytes)
        try handle.close()
        return file
    }

    private func upload(_ file: URL, to receiver: Receiver) async throws {
        let client = APIClient(transport: { _ in throw URLError(.badURL) }, uploadTransport: { try await receiver.receive($0, $1) })
        _ = try await client.uploadIpa(baseURL: "https://host.test", token: "token", file: file)
    }

    func testTheWholeFileArrivesAndTheCopyIsGone() async throws {
        let receiver = Receiver()
        try await upload(makeFile(bytes: 100_000), to: receiver)
        let received = await receiver.body
        let body = try XCTUnwrap(received)
        XCTAssertNotNil(body.range(of: Data(#"name="ipa"; filename="My %22App%22.ipa""#.utf8)))
        let start = try XCTUnwrap(body.range(of: Data("\r\n\r\n".utf8))).upperBound
        XCTAssertEqual(body[start ..< start + 5], Data("first".utf8))
        XCTAssertEqual(body.suffix(4), Data("--\r\n".utf8))
        XCTAssertGreaterThan(body.count, 100_000)
        let (inMemory, place) = await (receiver.hadBodyInMemory, receiver.place)
        XCTAssertFalse(inMemory)
        XCTAssertFalse(FileManager.default.fileExists(atPath: try XCTUnwrap(place).path))
    }

    func testTheCopyIsGoneAfterAFailureAndAfterCancelling() async throws {
        let receiver = Receiver(fails: true)
        let file = try makeFile(bytes: 1_000)
        do {
            try await upload(file, to: receiver)
            XCTFail("It has to fail")
        } catch {}
        let place = await receiver.place
        XCTAssertFalse(FileManager.default.fileExists(atPath: try XCTUnwrap(place).path))

        let large = try makeFile(bytes: 200_000_000)
        let cancelled = Task { try await upload(large, to: Receiver()) }
        cancelled.cancel()
        let result = await cancelled.result
        XCTAssertThrowsError(try result.get())
        let left = try FileManager.default.contentsOfDirectory(atPath: FileManager.default.temporaryDirectory.path).filter { $0.hasPrefix("upload-") }
        XCTAssertEqual(left, [])
    }

    func testALargeFileDoesNotLieInMemory() async throws {
        let receiver = Receiver()
        let before = largestMemoryUse()
        try await upload(makeFile(bytes: 600_000_000), to: receiver)
        let size = await receiver.size
        XCTAssertGreaterThan(size, 600_000_000)
        XCTAssertLessThan(largestMemoryUse() - before, 150_000_000)
    }

    /// The most this process has used at once since it began.
    private func largestMemoryUse() -> Int {
        var usage = rusage()
        getrusage(RUSAGE_SELF, &usage)
        return usage.ru_maxrss
    }

    @MainActor
    func testAFileThatIsTooLargeIsNotRead() async throws {
        let computer = StandInComputer()
        let model = pairedModel(computer)
        defer { model.clearPairing() }
        for (file, words) in [
            (try makeFile(bytes: UInt64(HelperViewModel.largestAppFile) + 1), "This file is too large. The limit is 2 GB"),
            (try makeFile(bytes: 0), "This app file is empty"),
            (try makeFile(named: "App.zip", bytes: 10), "Choose an .ipa file"),
        ] {
            let imported = await model.importFile(at: file)
            XCTAssertNil(imported)
            XCTAssertEqual(model.errorMessage, words)
        }
        let uploads = await computer.count("POST ipas/upload")
        XCTAssertEqual(uploads, 0)
    }
}
