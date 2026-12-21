import Foundation

/// Öffentliche DWD-Daten über Bright Sky (https://brightsky.dev), ohne Schlüssel.
/// Es wird nur der Ort der Wohnung (gerundet) übertragen.
actor BrightSky {
    static let shared = BrightSky()
    private let base = URL(string: "https://api.brightsky.dev")!

    private let decoder: JSONDecoder = {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .custom { decoder in
            let s = try decoder.singleValueContainer().decode(String.self)
            let f = ISO8601DateFormatter()
            if let date = f.date(from: s) { return date }
            f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            if let date = f.date(from: s) { return date }
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Datum: \(s)"))
        }
        return d
    }()

    private func get<T: Decodable>(_ path: String, _ query: [String: String]) async throws -> T {
        var c = URLComponents(url: base.appending(path: path), resolvingAgainstBaseURL: false)!
        c.queryItems = query.map { URLQueryItem(name: $0.key, value: $0.value) }
        var req = URLRequest(url: c.url!)
        req.timeoutInterval = 20
        let (data, response) = try await URLSession.shared.data(for: req)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else {
            throw ServiceError(message: "Der Wetterdienst ist gerade nicht erreichbar.")
        }
        return try decoder.decode(T.self, from: data)
    }

    private func coords(_ lat: Double, _ lon: Double) -> [String: String] {
        ["lat": String(format: "%.2f", lat), "lon": String(format: "%.2f", lon), "tz": "Europe/Berlin"]
    }

    /// Stundenwerte von heute 0 Uhr bis in 8 Tagen (Messung + MOSMIX-Vorhersage).
    func forecast(lat: Double, lon: Double) async throws -> [BSWeather] {
        struct R: Decodable { var weather: [BSWeather] }
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(identifier: "Europe/Berlin") ?? .current
        let start = cal.startOfDay(for: .now)
        let end = cal.date(byAdding: .day, value: 8, to: start) ?? start
        let f = ISO8601DateFormatter()
        var q = coords(lat, lon)
        q["date"] = f.string(from: start)
        q["last_date"] = f.string(from: end)
        let r: R = try await get("weather", q)
        return r.weather
    }

    /// Gemessene Stundenwerte der letzten Tage (bis heute 0 Uhr).
    func past(lat: Double, lon: Double, days: Int) async throws -> [BSWeather] {
        struct R: Decodable { var weather: [BSWeather] }
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(identifier: "Europe/Berlin") ?? .current
        let end = cal.startOfDay(for: .now)
        let start = cal.date(byAdding: .day, value: -days, to: end) ?? end
        let f = ISO8601DateFormatter()
        var q = coords(lat, lon)
        q["date"] = f.string(from: start)
        q["last_date"] = f.string(from: end)
        let r: R = try await get("weather", q)
        return r.weather.filter { $0.timestamp < end }
    }

    func current(lat: Double, lon: Double) async throws -> BSWeather {
        struct R: Decodable { var weather: BSWeather }
        let r: R = try await get("current_weather", coords(lat, lon))
        return r.weather
    }

    func alerts(lat: Double, lon: Double) async throws -> (alerts: [BSAlert], location: BSAlertLocation?) {
        struct R: Decodable { var alerts: [BSAlert]; var location: BSAlertLocation? }
        let r: R = try await get("alerts", coords(lat, lon))
        return (r.alerts, r.location)
    }

    /// Radar-Niederschlag am Ort für die nächsten zwei Stunden (Werte: 0,01 mm je 5 Minuten).
    func nowcast(lat: Double, lon: Double) async throws -> [NowcastPoint] {
        struct Frame: Decodable { var timestamp: Date; var precipitation_5: [[Int]] }
        struct R: Decodable { var radar: [Frame] }
        var q = coords(lat, lon)
        q["distance"] = "2000"
        q["format"] = "plain"
        q["date"] = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-15 * 60))
        let r: R = try await get("radar", q)
        return r.radar.map { f in
            let rows = f.precipitation_5
            let mid = rows.isEmpty ? [] : rows[rows.count / 2]
            let v = mid.isEmpty ? 0 : mid[mid.count / 2]
            return NowcastPoint(time: f.timestamp, mmPerHour: Double(v) * 0.01 * 12)
        }
    }
}
