import Foundation

struct APIError: LocalizedError {
    let message: String
    let status: Int
    var errorDescription: String? { message }
}

/// つづきサーバーとの通信。AIの呼び出しやAPIキーの保存はサーバー側で行い、端末は持たない。
final class APIClient {
    var baseURL: URL?
    var token: String?
    private let session: URLSession

    init(session: URLSession = .shared) { self.session = session }

    func request(_ method: String, _ path: String, body: JSON? = nil, authorized: Bool = true) async throws -> JSON {
        guard let base = baseURL, let url = URL(string: path, relativeTo: base) else { throw APIError(message: "サーバーのURLが正しくありません", status: 0) }
        var req = URLRequest(url: url, timeoutInterval: 120)
        req.httpMethod = method
        if authorized, let t = token { req.setValue("Bearer \(t)", forHTTPHeaderField: "Authorization") }
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONEncoder().encode(body)
        }
        let data: Data, resp: URLResponse
        do { (data, resp) = try await session.data(for: req) }
        catch { throw APIError(message: "サーバーにつながっていません", status: 0) }
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        let json = (try? JSONDecoder().decode(JSON.self, from: data)) ?? .null
        if status >= 400 {
            throw APIError(message: json["error"].str ?? "エラーが起きました（\(status)）", status: status)
        }
        return json
    }

    func get(_ path: String) async throws -> JSON { try await request("GET", path) }
    func post(_ path: String, _ body: JSON = [:]) async throws -> JSON { try await request("POST", path, body: body) }
    func put(_ path: String, _ body: JSON = [:]) async throws -> JSON { try await request("PUT", path, body: body) }
    func patch(_ path: String, _ body: JSON = [:]) async throws -> JSON { try await request("PATCH", path, body: body) }
    func delete(_ path: String) async throws -> JSON { try await request("DELETE", path) }

    /// 画面への即時配信（SSE）。切れたら呼び出し側が張り直す
    func stream() async throws -> URLSession.AsyncBytes {
        guard let base = baseURL, let url = URL(string: "/api/stream", relativeTo: base) else { throw APIError(message: "URLが正しくありません", status: 0) }
        var req = URLRequest(url: url, timeoutInterval: 3600)
        if let t = token { req.setValue("Bearer \(t)", forHTTPHeaderField: "Authorization") }
        req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        let (bytes, resp) = try await session.bytes(for: req)
        guard (resp as? HTTPURLResponse)?.statusCode == 200 else { throw APIError(message: "配信につながりません", status: 0) }
        return bytes
    }
}
