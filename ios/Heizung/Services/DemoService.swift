import Foundation

/// Beispieldaten, damit man die App ohne Server ausprobieren kann.
actor DemoService: HomeService {
    private var state: HomeState
    private var settings = PresenceSettings(dropC: 1.5, waitMin: 120, preheatKm: 20)
    private var aiEnabled = true

    init() {
        let now = Date()
        func room(_ id: String, _ name: String, _ actual: Double, _ target: Double, _ hum: Double, heating: Bool) -> Room {
            Room(id: id, name: name, actual: actual, target: target, humidity: hum, co2: 640, valve: heating ? 0.4 : 0, mode: .auto, manualUntil: nil, heating: heating, today: nil)
        }
        state = HomeState(
            rooms: [
                room("wohn", "Wohnzimmer", 20.6, 21, 44, heating: true),
                room("essen", "Essen/Küche", 20.3, 21, 47, heating: true),
                room("buero", "Büro", 20.8, 21, 42, heating: false),
                room("bad", "Bad", 21.2, 21, 58, heating: false),
                room("dusche", "Dusche", 21.0, 21, 61, heating: false),
                room("schlaf", "Schlafzimmer", 17.4, 16, 51, heating: false),
            ],
            eco: .init(active: false, temperature: 17, until: nil),
            vacation: .init(active: false, until: nil, temperature: nil),
            ai: .init(enabled: true, lastRun: now.addingTimeInterval(-40 * 60), nextRun: now.addingTimeInterval(140 * 60),
                      summary: "Schlafzimmer auf 16 °C gesenkt, dort ist es seit Tagen zu warm. Wohnräume heizen ab 14:30 für den Abend vor."),
            presence: .init(people: [
                Person(device: "katrin", name: "Katrin", state: .home, since: now.addingTimeInterval(-3 * 3600)),
                Person(device: "marvin", name: "Marvin", state: .away, since: now.addingTimeInterval(-5 * 3600)),
            ], setback: nil),
            me: .init(device: "katrin")
        )
    }

    func home() async throws -> HomeState {
        try await pause()
        var s = state
        s.ai.enabled = aiEnabled
        return s
    }

    func room(_ id: String) async throws -> Room {
        try await pause()
        guard var r = state.rooms.first(where: { $0.id == id }) else { throw ServiceError(message: "Raum nicht gefunden.") }
        r.today = id == "schlaf"
            ? [.init(from: "00:00", to: "24:00", temp: 16)]
            : [.init(from: "00:00", to: "06:00", temp: 19), .init(from: "06:00", to: "16:00", temp: 19), .init(from: "16:00", to: "22:00", temp: 21), .init(from: "22:00", to: "24:00", temp: 19)]
        return r
    }

    func setTarget(room: String, temperature: Double) async throws {
        try await pause()
        guard let i = state.rooms.firstIndex(where: { $0.id == room }) else { return }
        state.rooms[i].target = temperature
        state.rooms[i].mode = .manual
        state.rooms[i].manualUntil = Date().addingTimeInterval(4 * 3600)
        state.rooms[i].heating = temperature > (state.rooms[i].actual ?? 0)
    }

    func setAuto(room: String) async throws {
        try await pause()
        guard let i = state.rooms.firstIndex(where: { $0.id == room }) else { return }
        state.rooms[i].mode = .auto
        state.rooms[i].manualUntil = nil
    }

    func setEco(_ active: Bool) async throws { try await pause(); state.eco.active = active }

    func setVacation(active: Bool, until: Date?, temperature: Double?) async throws {
        try await pause()
        state.vacation.active = active
        state.vacation.until = until
        if let temperature { state.vacation.temperature = temperature }
    }

    func ai() async throws -> AIOverview {
        try await pause()
        let cal = Calendar.current
        func at(_ h: Int, _ m: Int) -> Date { cal.date(bySettingHour: h, minute: m, second: 0, of: .now) ?? .now }
        return AIOverview(
            enabled: aiEnabled,
            hasKey: true,
            summary: nil,
            limits: .init(min: 16, max: 23, maxStep: 1),
            log: [
                .init(time: at(6, 0), room: "Bad", change: "Bad 06–08 Uhr auf 23 °C", reason: "Morgens soll es im Bad warm sein."),
                .init(time: at(9, 0), room: "Schlafzimmer", change: "Schlafzimmer 17 → 16 °C", reason: "Raum war die letzten Nächte über 18 °C, obwohl 17 °C eingestellt waren."),
                .init(time: at(12, 0), room: "Wohnzimmer", change: "Wohnzimmer Vorlauf 30 Min früher", reason: "Am Dienstag wurde 21 °C erst um 17:20 erreicht."),
            ],
            next: [
                .init(time: at(14, 30), room: "Wohnzimmer", temperature: 21, reason: "Vorheizen für den Abend, Fußbodenheizung braucht ca. 90 Min."),
                .init(time: at(22, 0), room: nil, temperature: 19, reason: "Nachtabsenkung der Wohnräume."),
            ],
            offsets: [
                .init(roomId: "schlaf", room: "Schlafzimmer", current: 0, measurements: 3, difference: 0.8, recommend: 0.8),
                .init(roomId: "bad", room: "Bad", current: 0, measurements: 0, difference: nil, recommend: nil),
            ]
        )
    }

    func setAI(enabled: Bool) async throws { try await pause(); aiEnabled = enabled }

    func chat(_ messages: [ChatMessage]) async throws -> ChatReply {
        try await Task.sleep(for: .seconds(1.2))
        let last = messages.last?.text.lowercased() ?? ""
        if last.contains("wärmer") || last.contains("waermer") {
            return ChatReply(reply: "Ich stelle das Wohnzimmer von 21 auf 23 °C. Bei der Fußbodenheizung dauert das etwa 3 Stunden. Der Wert gilt bis heute 22 Uhr, danach plane ich wieder selbst.",
                             actions: [.init(summary: "Wohnzimmer 23 °C bis 22:00")], reaction: "🔥")
        }
        if last.contains("schlaf") {
            return ChatReply(reply: "Das Schlafzimmer steht auf **16 °C**, weil es dort laut Messwerten immer zu warm war.\n\n**Mögliche Gründe:**\n- Wärme aus den Nachbarräumen\n- Thermostat hängt an einer warmen Wand", actions: [], reaction: "🤔")
        }
        if last.contains("danke") {
            return ChatReply(reply: "Gern!", actions: [], reaction: "❤️")
        }
        return ChatReply(reply: "Das ist eine Demo. Mit dem echten Server kann ich dir alles zur Heizung beantworten und Einstellungen ändern.", actions: [], reaction: nil)
    }

    func reportPresence(_ state: PresenceState) async throws {
        if let i = self.state.presence.people.firstIndex(where: { $0.device == "katrin" }) {
            self.state.presence.people[i].state = state
            self.state.presence.people[i].since = .now
        }
    }

    func presenceSettings() async throws -> PresenceSettings { settings }
    func savePresenceSettings(_ s: PresenceSettings) async throws { settings = s }

    private var displaySchedule = DisplaySchedule(enabled: true, offAt: "22:00", onWeekday: "08:00", onWeekend: "10:00", dayLevel: 1, rooms: ["schlaf"])
    private var displayLevels: [String: Double] = [:]

    func displays() async throws -> DisplayOverview {
        try await pause()
        let list = state.rooms.map { DisplayInfo(roomId: $0.id, room: $0.name, deviceId: nil, level: displayLevels[$0.id] ?? 1) }
        return DisplayOverview(schedule: displaySchedule, displays: list, supported: true)
    }

    func saveDisplaySchedule(_ s: DisplaySchedule) async throws { try await pause(); displaySchedule = s }
    func setDisplay(room: String, level: Double) async throws { try await pause(); displayLevels[room] = level }

    func weather() async throws -> HomeWeather {
        try await pause()
        let now = Date()
        let history = stride(from: 48.0, through: 0, by: -0.25).map { h -> HomeWeather.Point in
            let t = now.addingTimeInterval(-h * 3600)
            let hour = Double(Calendar.current.component(.hour, from: t))
            return .init(t: t, temp: 3 + 3 * sin((hour - 9) / 24 * 2 * .pi))
        }
        return HomeWeather(location: .init(lat: 52.52, lon: 13.40, name: "Demo-Stadt"),
                           current: .init(temp: history.last?.temp, humidity: 86, wind: 12, windDir: 230, condition: "CLOUDY",
                                          daytime: "DAY", minToday: 0.8, maxToday: 5.9, at: now.addingTimeInterval(-300)),
                           history: history)
    }

    func daily(days: Int) async throws -> DailyOverview {
        try await pause()
        let f = DateFormatter()
        f.dateFormat = "yyyy-MM-dd"
        return DailyOverview(days: (0..<min(days, 14)).reversed().map { i in
            let d = Calendar.current.date(byAdding: .day, value: -i, to: .now) ?? .now
            let lo = Double((i * 7) % 6) - 2
            return .init(date: f.string(from: d), rooms: [
                "Außen": .init(min: lo, max: lo + 6, avg: lo + 3, heatHours: nil),
                "Bad": .init(min: 20, max: 23, avg: 21.5, heatHours: Double(8 - Int(lo))),
                "Wohnzimmer": .init(min: 19, max: 21.5, avg: 20.2, heatHours: Double(5 - Int(lo) / 2)),
            ])
        })
    }

    func history(room: String, hours: Int) async throws -> RoomHistory {
        try await pause()
        // Gedachter Verlauf einer trägen Fußbodenheizung: langsames Aufheizen, leichtes Überschwingen.
        let step: TimeInterval = hours <= 24 ? 600 : 1800
        let start = Date().addingTimeInterval(-Double(hours) * 3600)
        var points: [RoomHistory.Point] = []
        var actual = 19.6
        var t = start
        while t <= .now {
            let h = Calendar.current.component(.hour, from: t)
            let target: Double = (16..<22).contains(h) ? 21 : 19
            let valve: Double = actual < target - 0.2 ? 1 : (actual < target ? 0.4 : 0)
            actual += (valve * 0.09 - 0.035) * step / 600
            actual = min(max(actual, 18.4), 21.8)
            points.append(.init(t: t, actual: (actual * 10).rounded() / 10, target: target, valve: valve, humidity: 45))
            t.addTimeInterval(step)
        }
        return RoomHistory(points: points, stats: .init(inBand: 0.82, maxOver: 0.6, maxUnder: 1.1, valveOnShare: 0.37), verdict: "ok",
                           findings: ["Morgens dauert das Aufheizen gut 2 Stunden. Der Vorlauf von 90 Minuten könnte etwas länger sein."])
    }

    private func pause() async throws { try await Task.sleep(for: .milliseconds(250)) }

    func widgetToken() async throws -> String { throw ServiceError(message: "Im Demo-Modus gibt es keine Widgets.") }
}
