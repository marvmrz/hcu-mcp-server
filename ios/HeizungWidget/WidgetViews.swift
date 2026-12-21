import SwiftUI
import WidgetKit

// MARK: Farben und Zahlen (wie in der App)

enum WTheme {
    static let background = dynamic(light: 0xF5F3EE, dark: 0x1C1A18)
    static let card = dynamic(light: 0xFFFFFF, dark: 0x2A2723)
    static let text = dynamic(light: 0x1C1B19, dark: 0xF2EFE9)
    static let secondary = dynamic(light: 0x5E5A53, dark: 0xA9A398)
    static let accent = dynamic(light: 0xC2541F, dark: 0xE07A45)
    static let cool = dynamic(light: 0x2B63A6, dark: 0x6FA0DC)
    static let home = dynamic(light: 0x2E7D4F, dark: 0x5DBB84)

    private static func dynamic(light: UInt32, dark: UInt32) -> Color {
        Color(UIColor { $0.userInterfaceStyle == .dark ? rgb(dark) : rgb(light) })
    }

    private static func rgb(_ hex: UInt32) -> UIColor {
        UIColor(red: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255, blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
    }
}

enum WFormat {
    private static let de = Locale(identifier: "de_DE")

    static func temp(_ v: Double?, digits: Int = 1) -> String {
        guard let v else { return "–" }
        return v.formatted(.number.precision(.fractionLength(digits)).locale(de)) + "°"
    }

    static func day(_ d: Date?) -> String {
        guard let d else { return "" }
        return d.formatted(.dateTime.day().month(.twoDigits).locale(de))
    }

    static func time(_ d: Date) -> String {
        d.formatted(.dateTime.hour().minute().locale(de))
    }

    /// Kurzer Modus-Text, z. B. "Urlaub bis 28.12." oder "Eco".
    static func mode(_ m: WidgetData.Mode?) -> String? {
        if let v = m?.vacation { return v.until.map { "Urlaub bis \(day($0))" } ?? "Urlaub" }
        if let e = m?.eco { return e.until.map { "Eco bis \(day($0))" } ?? "Eco" }
        return nil
    }

    static func shortName(_ name: String) -> String {
        let n = name.trimmingCharacters(in: .whitespaces)
        if n.hasPrefix("Essen") { return "Küche" }
        if n.hasPrefix("Schlaf") { return "Schlafen" }
        if n.hasPrefix("Wohn") { return "Wohnen" }
        return n
    }
}

extension WidgetData {
    static let sample = WidgetData(
        updatedAt: .now,
        rooms: [
            .init(id: "1", name: "Bad", actual: 21.4, target: 21, humidity: 55, heating: false, valve: 0),
            .init(id: "2", name: "Büro", actual: 20.6, target: 21, humidity: 41, heating: true, valve: 0.6),
            .init(id: "3", name: "Wohnzimmer", actual: 20.9, target: 21, humidity: 44, heating: true, valve: 0.4),
            .init(id: "4", name: "Essen/Küche", actual: 20.2, target: 19, humidity: 47, heating: false, valve: 0),
            .init(id: "5", name: "Schlafzimmer", actual: 18.1, target: 17, humidity: 50, heating: false, valve: 0),
            .init(id: "6", name: "Dusche", actual: 21.8, target: 21, humidity: 60, heating: false, valve: 0),
        ],
        outdoor: .init(temp: 3.5, condition: "Bewölkt", daytime: "DAY"),
        mode: nil,
        presence: .init(home: 2, total: 2),
        ai: .init(enabled: true, summaryShort: "Alles im Plan, Büro heizt für den Nachmittag vor."))
}

// MARK: Ganze Wohnung

struct HomeWidgetView: View {
    var entry: HomeEntry
    @Environment(\.widgetFamily) private var family

    var body: some View {
        switch family {
        case .accessoryInline: inline
        case .accessoryCircular: circular
        default:
            if let data = entry.data { full(data) } else { NotSignedIn() }
        }
    }

    private var inline: some View {
        let parts = [entry.data?.outdoor?.temp.map { "Außen \(WFormat.temp($0, digits: 0))" }, WFormat.mode(entry.data?.mode)].compactMap { $0 }
        return Label(parts.isEmpty ? "Heizung" : parts.joined(separator: " · "), systemImage: "thermometer.medium")
    }

    private var circular: some View {
        ZStack {
            AccessoryWidgetBackground()
            VStack(spacing: 0) {
                Image(systemName: entry.data?.mode?.vacation != nil ? "suitcase" : "thermometer.medium")
                    .font(.system(size: 12, weight: .semibold))
                Text(WFormat.temp(entry.data?.outdoor?.temp, digits: 0))
                    .font(.system(size: 18, weight: .semibold, design: .rounded))
                Text("außen").font(.system(size: 9))
            }
        }
    }

    private func full(_ data: WidgetData) -> some View {
        let large = family == .systemLarge
        return VStack(alignment: .leading, spacing: large ? 10 : 6) {
            header(data)
            LazyVGrid(columns: [GridItem(.flexible(), spacing: 6), GridItem(.flexible(), spacing: 6)], spacing: 6) {
                ForEach(data.rooms) { RoomTile(room: $0, large: large) }
            }
            if large {
                if let text = data.ai?.summaryShort, data.ai?.enabled == true {
                    Label { Text(text).lineLimit(3) } icon: { Image(systemName: "sparkles").foregroundStyle(WTheme.accent) }
                        .font(.footnote)
                        .foregroundStyle(WTheme.text)
                }
                Spacer(minLength: 0)
                Text("Stand \(WFormat.time(data.updatedAt))")
                    .font(.caption2)
                    .foregroundStyle(WTheme.secondary)
            }
        }
    }

    private func header(_ data: WidgetData) -> some View {
        HStack(spacing: 6) {
            if let t = data.outdoor?.temp {
                Label(WFormat.temp(t), systemImage: "thermometer.medium")
                    .foregroundStyle(WTheme.text)
            }
            Spacer(minLength: 4)
            if let mode = WFormat.mode(data.mode) {
                Text(mode)
                    .padding(.horizontal, 6).padding(.vertical, 2)
                    .background(WTheme.cool.opacity(0.15), in: Capsule())
                    .foregroundStyle(WTheme.cool)
            } else if let p = data.presence {
                Label("\(p.home)/\(p.total)", systemImage: p.home > 0 ? "house.fill" : "figure.walk")
                    .foregroundStyle(p.home > 0 ? WTheme.home : WTheme.secondary)
            }
        }
        .font(.caption.weight(.semibold))
        .lineLimit(1)
    }
}

struct RoomTile: View {
    var room: WidgetData.WRoom
    var large: Bool

    private var target: String {
        WFormat.temp(room.target, digits: room.target.map { $0.rounded() == $0 } == true ? 0 : 1)
    }

    var body: some View {
        Group {
            if large {
                VStack(alignment: .leading, spacing: 1) {
                    HStack(spacing: 3) {
                        name
                        Spacer(minLength: 0)
                        flame
                    }
                    HStack(alignment: .firstTextBaseline, spacing: 4) {
                        Text(WFormat.temp(room.actual))
                            .font(.system(size: 20, weight: .semibold, design: .rounded))
                            .foregroundStyle(WTheme.text)
                        Text("→ \(target)").font(.caption2).foregroundStyle(WTheme.secondary)
                    }
                    if let h = room.humidity {
                        Text("\(Int(h.rounded())) % Feuchte").font(.caption2).foregroundStyle(WTheme.secondary)
                    }
                }
                .padding(8)
            } else {
                HStack(alignment: .firstTextBaseline, spacing: 3) {
                    name
                    Spacer(minLength: 2)
                    flame
                    Text(WFormat.temp(room.actual))
                        .font(.system(size: 14, weight: .semibold, design: .rounded))
                        .foregroundStyle(WTheme.text)
                    Text(target).font(.system(size: 10)).foregroundStyle(WTheme.secondary)
                }
                .lineLimit(1)
                .padding(.horizontal, 8)
                .padding(.vertical, 7)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(WTheme.card, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private var name: some View {
        Text(WFormat.shortName(room.name))
            .font(.caption2.weight(.medium))
            .foregroundStyle(WTheme.secondary)
            .lineLimit(1)
    }

    @ViewBuilder private var flame: some View {
        if room.heating == true {
            Image(systemName: "flame.fill").font(.system(size: 9)).foregroundStyle(WTheme.accent)
        }
    }
}

// MARK: Ein Raum

struct RoomWidgetView: View {
    var entry: RoomEntry
    @Environment(\.widgetFamily) private var family

    var body: some View {
        if let room = entry.room {
            switch family {
            case .accessoryRectangular: rectangular(room)
            case .accessoryCircular: circular(room)
            default: small(room)
            }
        } else {
            NotSignedIn()
        }
    }

    private func small(_ room: WidgetData.WRoom) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack {
                Text(room.name.trimmingCharacters(in: .whitespaces))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(WTheme.text)
                    .lineLimit(1)
                Spacer(minLength: 0)
                Image(systemName: room.heating == true ? "flame.fill" : "flame")
                    .foregroundStyle(room.heating == true ? WTheme.accent : WTheme.secondary.opacity(0.5))
            }
            Spacer(minLength: 0)
            Text(WFormat.temp(room.actual))
                .font(.system(size: 40, weight: .semibold, design: .rounded))
                .foregroundStyle(WTheme.text)
                .minimumScaleFactor(0.7)
            Text("Soll \(WFormat.temp(room.target))")
                .font(.footnote)
                .foregroundStyle(WTheme.secondary)
            Spacer(minLength: 0)
            HStack(spacing: 8) {
                if let h = room.humidity {
                    Label("\(Int(h.rounded())) %", systemImage: "humidity")
                }
                Spacer(minLength: 0)
                if let mode = WFormat.mode(entry.data?.mode) {
                    Text(mode.hasPrefix("Urlaub") ? "Urlaub" : mode).foregroundStyle(WTheme.cool)
                } else if let t = entry.data?.outdoor?.temp {
                    Text("außen \(WFormat.temp(t, digits: 0))")
                }
            }
            .font(.caption2)
            .foregroundStyle(WTheme.secondary)
            .lineLimit(1)
        }
    }

    private func rectangular(_ room: WidgetData.WRoom) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 4) {
                Text(room.name.trimmingCharacters(in: .whitespaces)).font(.headline).widgetAccentable()
                if room.heating == true { Image(systemName: "flame.fill") }
            }
            Text("\(WFormat.temp(room.actual)) · Soll \(WFormat.temp(room.target))")
            if let mode = WFormat.mode(entry.data?.mode) {
                Text(mode).foregroundStyle(.secondary)
            } else if let t = entry.data?.outdoor?.temp {
                Text("Außen \(WFormat.temp(t))").foregroundStyle(.secondary)
            }
        }
        .lineLimit(1)
    }

    private func circular(_ room: WidgetData.WRoom) -> some View {
        ZStack {
            AccessoryWidgetBackground()
            VStack(spacing: 0) {
                Image(systemName: room.heating == true ? "flame.fill" : "house")
                    .font(.system(size: 11, weight: .semibold))
                Text(WFormat.temp(room.actual, digits: 0))
                    .font(.system(size: 18, weight: .semibold, design: .rounded))
                Text(WFormat.shortName(room.name)).font(.system(size: 8)).lineLimit(1)
            }
            .padding(.horizontal, 4)
        }
    }
}

struct NotSignedIn: View {
    var body: some View {
        VStack(spacing: 6) {
            Image(systemName: "lock.open")
                .foregroundStyle(WTheme.accent)
            Text("Einmal die Heizungs-App öffnen")
                .font(.caption)
                .multilineTextAlignment(.center)
                .foregroundStyle(WTheme.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
