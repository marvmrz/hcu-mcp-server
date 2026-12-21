import AppIntents
import WidgetKit

struct RoomEntity: AppEntity {
    var id: String
    var name: String

    static var typeDisplayRepresentation: TypeDisplayRepresentation = "Raum"
    static var defaultQuery = RoomQuery()
    var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(name)") }
}

struct RoomQuery: EntityQuery {
    private var all: [RoomEntity] {
        (WidgetStore.snapshot?.rooms ?? []).map { RoomEntity(id: $0.id, name: $0.name) }
    }

    func entities(for identifiers: [RoomEntity.ID]) async throws -> [RoomEntity] {
        all.filter { identifiers.contains($0.id) }
    }

    func suggestedEntities() async throws -> [RoomEntity] { all }

    func defaultResult() async -> RoomEntity? {
        all.first { $0.name.hasPrefix("Wohn") } ?? all.first
    }
}

struct SelectRoomIntent: WidgetConfigurationIntent {
    static var title: LocalizedStringResource = "Raum wählen"
    static var description = IntentDescription("Welcher Raum im Widget angezeigt wird.")

    @Parameter(title: "Raum")
    var room: RoomEntity?
}
