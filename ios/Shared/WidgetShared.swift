import Foundation

/// Gemeinsam für App und Widget: kleiner Datenstand für die Widgets und der Weg dorthin.
/// Gleiches Format wie GET /api/v1/widget des Servers.
struct WidgetData: Codable, Equatable {
    var updatedAt: Date
    var rooms: [WRoom]
    var outdoor: Outdoor?
    var mode: Mode?
    var presence: Presence?
    var ai: AI?

    struct WRoom: Codable, Equatable, Identifiable {
        var id: String
        var name: String
        var actual: Double?
        var target: Double?
        var humidity: Double?
        var heating: Bool?
        var valve: Double?
    }

    struct Outdoor: Codable, Equatable { var temp: Double?; var condition: String?; var daytime: String? }
    struct Mode: Codable, Equatable {
        var vacation: Setting?
        var eco: Setting?
        struct Setting: Codable, Equatable { var until: Date?; var temp: Double? }
    }
    struct Presence: Codable, Equatable { var home: Int; var total: Int }
    struct AI: Codable, Equatable { var enabled: Bool; var summaryShort: String? }
}

/// Ablage in der App-Gruppe, die App und Widget teilen.
enum WidgetStore {
    static let group = "group.dev.marvinmerz.heizung"
    static let kind = (home: "HeizungHome", room: "HeizungRoom")

    private static var defaults: UserDefaults? { UserDefaults(suiteName: group) }

    static let encoder: JSONEncoder = {
        let e = JSONEncoder()
        e.dateEncodingStrategy = .iso8601
        return e
    }()

    static let decoder: JSONDecoder = {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .custom { decoder in
            let c = try decoder.singleValueContainer()
            let s = try c.decode(String.self)
            let frac = ISO8601DateFormatter()
            frac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            if let d = frac.date(from: s) ?? ISO8601DateFormatter().date(from: s) { return d }
            // Nur ein Tag ("2026-12-28")
            let day = DateFormatter()
            day.locale = Locale(identifier: "en_US_POSIX")
            day.timeZone = TimeZone(identifier: "Europe/Berlin")
            day.dateFormat = "yyyy-MM-dd"
            if let d = day.date(from: s) { return d }
            throw DecodingError.dataCorruptedError(in: c, debugDescription: "Datum: \(s)")
        }
        return d
    }()

    // MARK: Letzter Stand (von der App geschrieben, vom Widget als Rückfall genutzt)

    static var snapshot: WidgetData? {
        get { defaults?.data(forKey: "snapshot").flatMap { try? decoder.decode(WidgetData.self, from: $0) } }
        set { defaults?.set(newValue.flatMap { try? encoder.encode($0) }, forKey: "snapshot") }
    }

    // MARK: Zugang nur zum Lesen der Widget-Daten

    static var server: URL? {
        get { defaults?.string(forKey: "server").flatMap(URL.init(string:)) }
        set { defaults?.set(newValue?.absoluteString, forKey: "server") }
    }

    static var token: String? {
        get { defaults?.string(forKey: "token") }
        set { defaults?.set(newValue, forKey: "token") }
    }

    static func clear() {
        snapshot = nil
        server = nil
        token = nil
    }

    /// Holt den aktuellen Stand direkt vom Server. Klappt das nicht, bleibt der letzte Stand.
    static func fetch() async -> WidgetData? {
        guard let server, let token else { return snapshot }
        var request = URLRequest(url: server.appending(path: "api/v1/widget"))
        request.timeoutInterval = 15
        request.setValue("application/json", forHTTPHeaderField: "accept")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "authorization")
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            // Zugang weg: Schlüssel verwerfen, die App holt beim nächsten Öffnen einen neuen.
            if status == 401 { self.token = nil }
            guard status == 200 else { return snapshot }
            let fresh = try decoder.decode(WidgetData.self, from: data)
            snapshot = fresh
            return fresh
        } catch {
            return snapshot
        }
    }
}
