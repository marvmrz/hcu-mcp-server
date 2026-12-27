import Foundation

// Datenmodelle der JSON-API des HCU-Servers (/api/v1). Namen wie im Server.

struct HomeState: Codable, Equatable {
    var rooms: [Room]
    var eco: Eco
    var vacation: Vacation
    var ai: AIStatus
    var presence: Presence
    var me: Me?

    struct Eco: Codable, Equatable { var active: Bool; var temperature: Double?; var until: Date? }
    struct Vacation: Codable, Equatable { var active: Bool; var until: Date?; var temperature: Double? }
    struct AIStatus: Codable, Equatable { var enabled: Bool; var lastRun: Date?; var nextRun: Date?; var summary: String? }
    struct Presence: Codable, Equatable { var people: [Person]; var setback: Double? }
    struct Me: Codable, Equatable { var device: String }
}

struct Room: Codable, Identifiable, Equatable, Hashable {
    var id: String
    var name: String
    var actual: Double?
    var target: Double?
    var humidity: Double?
    var co2: Double?
    var valve: Double?
    var mode: Mode
    var manualUntil: Date?
    var heating: Bool
    var today: [Slot]?

    enum Mode: String, Codable { case auto, manual }

    struct Slot: Codable, Equatable, Hashable, Identifiable {
        var from: String
        var to: String
        var temp: Double
        var id: String { from + to }
    }
}

struct Person: Codable, Identifiable, Equatable {
    var device: String
    var name: String
    var state: PresenceState
    var since: Date?
    var id: String { device }
}

enum PresenceState: String, Codable {
    case home, away, approaching

    var label: String {
        switch self {
        case .home: "Zu Hause"
        case .away: "Unterwegs"
        case .approaching: "Auf dem Heimweg"
        }
    }
}

struct PresenceSettings: Codable, Equatable {
    var dropC: Double
    var waitMin: Int
    var preheatKm: Int
}

struct AIOverview: Codable, Equatable {
    var enabled: Bool
    var hasKey: Bool?
    var summary: String?
    var limits: Limits
    var log: [LogEntry]
    var next: [Planned]
    var offsets: [OffsetCheck]?
    var regulation: [Regulation]? = nil
    var notes: [Note]? = nil
    var reminders: [Reminder]? = nil
    var reports: [Report]? = nil
    var outdoor: Double? = nil

    struct Note: Codable, Equatable, Identifiable { var id: Int; var at: Date?; var text: String; var title: String? = nil }
    struct Reminder: Codable, Equatable, Identifiable { var id: Int; var due: Date; var task: String; var title: String? = nil }
    struct Report: Codable, Equatable, Identifiable {
        var at: Date
        var task: String?
        var text: String
        var title: String? = nil
        var id: Date { at }
    }

    struct Regulation: Codable, Equatable, Identifiable {
        var roomId: String
        var room: String
        var verdict: String?
        var findings: [String]?
        var id: String { roomId }
    }

    struct OffsetCheck: Codable, Equatable, Identifiable {
        var roomId: String?
        var room: String
        var current: Double?
        var measurements: Int?
        var difference: Double?
        var recommend: Double?
        var id: String { roomId ?? room }
    }

    struct Limits: Codable, Equatable { var min: Double; var max: Double; var maxStep: Double }

    struct LogEntry: Codable, Equatable, Identifiable {
        var time: Date
        var room: String?
        var change: String
        var reason: String?
        var id: String { "\(time.timeIntervalSince1970)-\(change)" }
    }

    struct Planned: Codable, Equatable, Identifiable {
        var time: Date
        var room: String?
        var temperature: Double?
        var reason: String?
        var id: String { "\(time.timeIntervalSince1970)-\(room ?? "")" }
    }
}

struct ChatMessage: Codable, Equatable, Identifiable {
    enum Role: String, Codable { case user, assistant }
    var role: Role
    var text: String
    var actions: [String] = []
    /// Emoji-Reaktion auf diese Nachricht (von der KI auf deine, von dir auf ihre).
    var reaction: String? = nil
    var date = Date()
    var failed = false
    var id = UUID()
}

/// Was an den Server geht: nur Rolle, Text und Reaktion.
struct ChatWireMessage: Encodable {
    var role: ChatMessage.Role
    var text: String
    var reaction: String?
}

struct ChatReply: Codable {
    var reply: String
    var actions: [Action]?
    /// Emoji, das die KI auf deine letzte Nachricht setzt.
    var reaction: String?
    struct Action: Codable { var summary: String }
}

/// Bereiche der Wohnung. Heute gibt es nur Heizung, die anderen kommen später dazu.
enum Category: String, CaseIterable, Identifiable {
    case all, heating, light, shutter, climate
    var id: String { rawValue }

    var label: String {
        switch self {
        case .all: "Alle Räume"
        case .heating: "Heizung"
        case .light: "Licht"
        case .shutter: "Rollläden"
        case .climate: "Klima"
        }
    }

    var available: Bool { self == .all || self == .heating }
}

// MARK: Display-Licht der Wandthermostate

struct DisplayOverview: Codable, Equatable {
    var schedule: DisplaySchedule
    var displays: [DisplayInfo]
    var supported: Bool?
}

struct DisplaySchedule: Codable, Equatable {
    var enabled: Bool
    var offAt: String
    var onWeekday: String
    var onWeekend: String
    var dayLevel: Double
    var rooms: [String]
}

struct DisplayInfo: Codable, Equatable, Identifiable {
    var roomId: String?
    var room: String
    var deviceId: String?
    var level: Double?
    var id: String { deviceId ?? roomId ?? room }
}

// MARK: Verlauf pro Raum (Regelung im Blick)

struct RoomHistory: Codable, Equatable {
    var points: [Point]
    var stats: Stats?
    var verdict: String?
    var findings: [String]? = nil

    struct Point: Codable, Equatable, Identifiable {
        var t: Date
        var actual: Double?
        var target: Double?
        var valve: Double?
        var humidity: Double?
        var id: Date { t }
    }

    struct Stats: Codable, Equatable {
        var inBand: Double?
        var maxOver: Double?
        var maxUnder: Double?
        var valveOnShare: Double?
    }
}
