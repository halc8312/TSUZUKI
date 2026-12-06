import XCTest
@testable import Tsuzuki

final class JSONTests: XCTestCase {
    func testDecodeAndSubscript() throws {
        let data = #"{"case":{"title":"比較","progress":{"done":4,"total":6},"tags":["a","b"],"ok":true,"none":null}}"#.data(using: .utf8)!
        let j = try JSONDecoder().decode(JSON.self, from: data)
        XCTAssertEqual(j["case"]["title"].string, "比較")
        XCTAssertEqual(j["case"]["progress"]["done"].int, 4)
        XCTAssertEqual(j["case"]["tags"].strings, ["a", "b"])
        XCTAssertTrue(j["case"]["ok"].bool)
        XCTAssertTrue(j["case"]["none"].isNull)
        XCTAssertTrue(j["missing"]["deep"].isNull, "存在しない項目は null として安全に読める")
    }

    func testBuildAndEncode() throws {
        let body: JSON = ["text": "こんにちは", "forceCase": true, "n": 3, "list": JSON(["x", "y"])]
        let data = try JSONEncoder().encode(body)
        let back = try JSONDecoder().decode(JSON.self, from: data)
        XCTAssertEqual(back["text"].string, "こんにちは")
        XCTAssertTrue(back["forceCase"].bool)
        XCTAssertEqual(back["n"].int, 3)
        XCTAssertEqual(back["list"].strings, ["x", "y"])
    }

    func testIdentifiableUsesServerId() {
        let a: JSON = ["id": "pr_1", "title": "x"]
        XCTAssertEqual(a.id, "pr_1")
    }

    func testCertaintyLabels() {
        XCTAssertEqual(Certainty.label("ok"), "確認済み")
        XCTAssertEqual(Certainty.label("conflict"), "食い違い")
        XCTAssertEqual(Certainty.label("detached"), "根拠が外れました")
    }

    func testDateLabelFormat() {
        XCTAssertFalse(dateLabel(1_700_000_000_000).isEmpty)
    }
}
