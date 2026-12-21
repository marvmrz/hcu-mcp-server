import Foundation

/// Alles, was die App vom Server braucht. Es gibt eine echte Umsetzung (LiveService)
/// und eine mit Beispieldaten (DemoService), damit die App auch ohne Server läuft.
protocol HomeService: Sendable {
    func home() async throws -> HomeState
    func room(_ id: String) async throws -> Room
    func setTarget(room: String, temperature: Double) async throws
    func setAuto(room: String) async throws
    func setEco(_ active: Bool) async throws
    func setVacation(active: Bool, until: Date?, temperature: Double?) async throws
    func ai() async throws -> AIOverview
    func setAI(enabled: Bool) async throws
    func chat(_ messages: [ChatMessage]) async throws -> ChatReply
    func reportPresence(_ state: PresenceState) async throws
    func presenceSettings() async throws -> PresenceSettings
    func savePresenceSettings(_ s: PresenceSettings) async throws
    func displays() async throws -> DisplayOverview
    func history(room: String, hours: Int) async throws -> RoomHistory
    func weather() async throws -> HomeWeather
    func daily(days: Int) async throws -> DailyOverview
    func saveDisplaySchedule(_ s: DisplaySchedule) async throws
    func setDisplay(room: String, level: Double) async throws
    /// Eigener Schlüssel nur zum Lesen der Widget-Daten (POST /api/v1/widget-token).
    func widgetToken() async throws -> String
}

struct ServiceError: LocalizedError {
    var message: String
    var errorDescription: String? { message }
    static let signedOut = ServiceError(message: "Die Anmeldung ist abgelaufen. Bitte neu verbinden.")
}
