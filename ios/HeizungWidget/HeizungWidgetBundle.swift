import SwiftUI
import WidgetKit

@main
struct HeizungWidgetBundle: WidgetBundle {
    var body: some Widget {
        HomeWidget()
        RoomWidget()
    }
}

// MARK: Ganze Wohnung

struct HomeEntry: TimelineEntry {
    var date: Date
    var data: WidgetData?
}

struct HomeProvider: TimelineProvider {
    func placeholder(in context: Context) -> HomeEntry { HomeEntry(date: .now, data: .sample) }

    func getSnapshot(in context: Context, completion: @escaping (HomeEntry) -> Void) {
        if context.isPreview { return completion(HomeEntry(date: .now, data: WidgetStore.snapshot ?? .sample)) }
        Task { completion(HomeEntry(date: .now, data: await WidgetStore.fetch())) }
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<HomeEntry>) -> Void) {
        Task {
            let entry = HomeEntry(date: .now, data: await WidgetStore.fetch())
            completion(Timeline(entries: [entry], policy: .after(.now.addingTimeInterval(15 * 60))))
        }
    }
}

struct HomeWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: WidgetStore.kind.home, provider: HomeProvider()) { entry in
            HomeWidgetView(entry: entry)
                .containerBackground(for: .widget) { WTheme.background }
        }
        .configurationDisplayName("Wohnung")
        .description("Alle Räume, Außentemperatur und Modus auf einen Blick.")
        .supportedFamilies([.systemMedium, .systemLarge, .accessoryInline, .accessoryCircular])
    }
}

// MARK: Ein Raum

struct RoomEntry: TimelineEntry {
    var date: Date
    var room: WidgetData.WRoom?
    var data: WidgetData?
}

struct RoomProvider: AppIntentTimelineProvider {
    func placeholder(in context: Context) -> RoomEntry {
        RoomEntry(date: .now, room: WidgetData.sample.rooms[2], data: .sample)
    }

    func snapshot(for configuration: SelectRoomIntent, in context: Context) async -> RoomEntry {
        let data = context.isPreview ? (WidgetStore.snapshot ?? .sample) : await WidgetStore.fetch()
        return entry(configuration, data)
    }

    func timeline(for configuration: SelectRoomIntent, in context: Context) async -> Timeline<RoomEntry> {
        let data = await WidgetStore.fetch()
        return Timeline(entries: [entry(configuration, data)], policy: .after(.now.addingTimeInterval(15 * 60)))
    }

    private func entry(_ configuration: SelectRoomIntent, _ data: WidgetData?) -> RoomEntry {
        let rooms = data?.rooms ?? []
        let room = rooms.first { $0.id == configuration.room?.id } ?? rooms.first { $0.name.hasPrefix("Wohn") } ?? rooms.first
        return RoomEntry(date: .now, room: room, data: data)
    }
}

struct RoomWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: WidgetStore.kind.room, intent: SelectRoomIntent.self, provider: RoomProvider()) { entry in
            RoomWidgetView(entry: entry)
                .containerBackground(for: .widget) { WTheme.background }
        }
        .configurationDisplayName("Raum")
        .description("Temperatur und Heizen für einen Raum. Raum per langem Drücken wählen.")
        .supportedFamilies([.systemSmall, .accessoryRectangular, .accessoryCircular])
    }
}
