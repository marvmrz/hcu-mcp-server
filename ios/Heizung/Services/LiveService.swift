import Foundation

/// Spricht mit dem HCU-Server über https://<server>/api/v1 und hält den Zugang aktuell.
final class LiveService: HomeService, @unchecked Sendable {
    let baseURL: URL
    private let tokens: TokenManager
    private let session: URLSession

    static let decoder: JSONDecoder = {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .custom { decoder in
            let s = try decoder.singleValueContainer().decode(String.self)
            let withFraction = ISO8601DateFormatter()
            withFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            if let date = withFraction.date(from: s) ?? ISO8601DateFormatter().date(from: s) { return date }
            throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Datum: \(s)"))
        }
        return d
    }()

    init(baseURL: URL, tokens: TokenManager) {
        self.baseURL = baseURL
        self.tokens = tokens
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 60 // Chat mit der KI kann dauern
        self.session = URLSession(configuration: config)
    }

    // MARK: HomeService

    func home() async throws -> HomeState { try await get("home") }
    func room(_ id: String) async throws -> Room { try await get("rooms/\(escape(id))") }
    func setTarget(room: String, temperature: Double) async throws { try await post("rooms/\(escape(room))/target", ["temperature": temperature]) }
    func setAuto(room: String) async throws { try await post("rooms/\(escape(room))/auto", [String: String]()) }
    func setEco(_ active: Bool) async throws { try await post("home/eco", ["active": active]) }

    func setVacation(active: Bool, until: Date?, temperature: Double?) async throws {
        struct Body: Encodable { var active: Bool; var until: String?; var temperature: Double? }
        let day = until.map { d -> String in
            let f = DateFormatter()
            f.calendar = Calendar(identifier: .gregorian)
            f.locale = Locale(identifier: "en_US_POSIX")
            f.dateFormat = "yyyy-MM-dd"
            return f.string(from: d)
        }
        try await post("home/vacation", Body(active: active, until: day, temperature: temperature))
    }

    func ai() async throws -> AIOverview { try await get("ai") }

    func widgetToken() async throws -> String {
        struct Reply: Decodable { var token: String }
        let reply: Reply = try await send("widget-token", method: "POST", body: [String: String]())
        return reply.token
    }
    func setAI(enabled: Bool) async throws { try await post("ai/enabled", ["enabled": enabled]) }

    func chat(_ messages: [ChatMessage]) async throws -> ChatReply {
        struct Body: Encodable { var messages: [ChatWireMessage] }
        let wire = messages.filter { !$0.failed }.suffix(40).map { ChatWireMessage(role: $0.role, text: $0.text, reaction: $0.reaction) }
        return try await send("chat", method: "POST", body: Body(messages: Array(wire)))
    }

    func reportPresence(_ state: PresenceState) async throws { try await post("presence", ["state": state.rawValue]) }
    func presenceSettings() async throws -> PresenceSettings { try await get("presence/settings") }
    func savePresenceSettings(_ s: PresenceSettings) async throws {
        let _: Empty = try await send("presence/settings", method: "PUT", body: s)
    }

    func displays() async throws -> DisplayOverview { try await get("displays") }
    func weather() async throws -> HomeWeather { try await get("weather") }
    func daily(days: Int) async throws -> DailyOverview { try await get("daily?days=\(days)") }
    func history(room: String, hours: Int) async throws -> RoomHistory { try await get("rooms/\(escape(room))/history?hours=\(hours)") }
    func saveDisplaySchedule(_ s: DisplaySchedule) async throws {
        let _: Empty = try await send("displays/schedule", method: "PUT", body: s)
    }
    func setDisplay(room: String, level: Double) async throws { try await post("displays/\(escape(room))", ["level": level]) }

    // MARK: Anfragen

    private struct Empty: Decodable {}
    private struct APIErrorBody: Decodable { var error: String }

    private func escape(_ s: String) -> String {
        s.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? s
    }

    private func get<T: Decodable>(_ path: String) async throws -> T {
        try await send(path, method: "GET", body: Optional<String>.none)
    }

    private func post<B: Encodable>(_ path: String, _ body: B) async throws {
        let _: Empty = try await send(path, method: "POST", body: body)
    }

    private func send<T: Decodable, B: Encodable>(_ path: String, method: String, body: B?) async throws -> T {
        // Query getrennt anhängen, sonst wird "?" im Pfad kodiert (%3F)
        let parts = path.split(separator: "?", maxSplits: 1).map(String.init)
        var url = baseURL.appending(path: "api/v1/" + parts[0])
        if parts.count > 1, var c = URLComponents(url: url, resolvingAgainstBaseURL: false) {
            c.percentEncodedQuery = parts[1]
            url = c.url ?? url
        }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "accept")
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "content-type")
            request.httpBody = try JSONEncoder().encode(body)
        }

        var (data, response) = try await authorized(request, forceRefresh: false)
        if (response as? HTTPURLResponse)?.statusCode == 401 {
            // Zugangstoken abgelaufen oder Server neu gestartet: einmal erneuern und wiederholen.
            (data, response) = try await authorized(request, forceRefresh: true)
        }
        var status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if [502, 503, 504].contains(status) {
            // Server startet gerade neu (z. B. nach einem Update): kurz warten, einmal wiederholen.
            try await Task.sleep(for: .seconds(3))
            (data, response) = try await authorized(request, forceRefresh: false)
            status = (response as? HTTPURLResponse)?.statusCode ?? 0
        }
        guard (200..<300).contains(status) else {
            if status == 401 { throw ServiceError.signedOut }
            if status == 502 || status == 504 { throw ServiceError(message: "Die Heizung ist gerade nicht erreichbar, der Server startet vermutlich neu. Bitte gleich nochmal versuchen.") }
            if status == 404 { throw ServiceError(message: "Diese Funktion kennt der Server noch nicht. Ein Update kommt automatisch.") }
            let text = (try? JSONDecoder().decode(APIErrorBody.self, from: data))?.error
            throw ServiceError(message: text ?? "Der Server antwortet mit Fehler \(status).")
        }
        if T.self == Empty.self || data.isEmpty { return try LiveService.decoder.decode(T.self, from: data.isEmpty ? Data("{}".utf8) : data) }
        return try LiveService.decoder.decode(T.self, from: data)
    }

    private func authorized(_ request: URLRequest, forceRefresh: Bool) async throws -> (Data, URLResponse) {
        var r = request
        let token = try await tokens.accessToken(forceRefresh: forceRefresh)
        r.setValue("Bearer \(token)", forHTTPHeaderField: "authorization")
        return try await session.data(for: r)
    }
}
