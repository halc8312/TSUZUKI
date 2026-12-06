import Foundation

/// サーバーの返答を柔らかく読むための型。サーバーの項目が増えても壊れない。
enum JSON: Codable, Hashable, Identifiable {
    case null
    case flag(Bool)
    case num(Double)
    case text(String)
    case list([JSON])
    case dict([String: JSON])

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let b = try? c.decode(Bool.self) { self = .flag(b) }
        else if let n = try? c.decode(Double.self) { self = .num(n) }
        else if let s = try? c.decode(String.self) { self = .text(s) }
        else if let a = try? c.decode([JSON].self) { self = .list(a) }
        else if let o = try? c.decode([String: JSON].self) { self = .dict(o) }
        else { self = .null }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case .flag(let b): try c.encode(b)
        case .num(let n): try c.encode(n)
        case .text(let s): try c.encode(s)
        case .list(let a): try c.encode(a)
        case .dict(let o): try c.encode(o)
        }
    }

    subscript(key: String) -> JSON {
        if case .dict(let o) = self { return o[key] ?? .null }
        return .null
    }
    subscript(index: Int) -> JSON {
        if case .list(let a) = self, a.indices.contains(index) { return a[index] }
        return .null
    }

    var isNull: Bool { if case .null = self { return true }; return false }
    var str: String? { if case .text(let s) = self { return s }; return nil }
    var string: String {
        switch self {
        case .text(let s): return s
        case .num(let n): return n == n.rounded() ? String(Int(n)) : String(n)
        case .flag(let b): return b ? "true" : "false"
        default: return ""
        }
    }
    var int: Int { if case .num(let n) = self { return Int(n) }; return 0 }
    var double: Double { if case .num(let n) = self { return n }; return 0 }
    var bool: Bool {
        switch self {
        case .flag(let b): return b
        case .num(let n): return n != 0
        default: return false
        }
    }
    var array: [JSON] { if case .list(let a) = self { return a }; return [] }
    var object: [String: JSON] { if case .dict(let o) = self { return o }; return [:] }
    var strings: [String] { array.compactMap { $0.str } }

    /// 画面の一覧用。サーバーのid、なければ中身から決める
    var id: String {
        let s = self["id"].string
        if !s.isEmpty { return s }
        return String(hashValue)
    }
}

extension JSON: ExpressibleByStringLiteral, ExpressibleByBooleanLiteral, ExpressibleByIntegerLiteral,
    ExpressibleByFloatLiteral, ExpressibleByNilLiteral, ExpressibleByArrayLiteral, ExpressibleByDictionaryLiteral {
    init(stringLiteral value: String) { self = .text(value) }
    init(booleanLiteral value: Bool) { self = .flag(value) }
    init(integerLiteral value: Int) { self = .num(Double(value)) }
    init(floatLiteral value: Double) { self = .num(value) }
    init(nilLiteral: ()) { self = .null }
    init(arrayLiteral elements: JSON...) { self = .list(elements) }
    init(dictionaryLiteral elements: (String, JSON)...) {
        var o: [String: JSON] = [:]
        for (k, v) in elements { o[k] = v }
        self = .dict(o)
    }
    init(_ strings: [String]) { self = .list(strings.map { .text($0) }) }
    init(_ s: String) { self = .text(s) }
    init(_ b: Bool) { self = .flag(b) }
}
