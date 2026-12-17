import SwiftUI

/// Zeitplan für das Display-Licht der Wandthermostate (läuft im Server auf der HCU,
/// funktioniert also auch, wenn kein iPhone in der Nähe ist).
struct DisplayScheduleView: View {
    @Environment(AppModel.self) private var model
    @State private var overview: DisplayOverview?
    @State private var saveTask: Task<Void, Never>?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                ErrorBanner()
                if let o = overview {
                    if o.supported == false {
                        Text("Die HCU lässt die Display-Helligkeit dieser Thermostate leider nicht von außen einstellen.")
                            .font(.footnote).foregroundStyle(Theme.accent)
                            .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                            .background(Theme.accentSoft, in: RoundedRectangle(cornerRadius: 14))
                    }
                    form(o.schedule, displays: o.displays.filter { $0.roomId != nil })
                } else {
                    ProgressView().frame(maxWidth: .infinity, minHeight: 200)
                }
            }
            .padding(20)
        }
        .refreshable { await load() }
        .screen("Display-Licht")
        .task { await load() }
    }

    @ViewBuilder
    private func form(_ s: DisplaySchedule, displays: [DisplayInfo]) -> some View {
        Toggle(isOn: bind(\.enabled)) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Nachts Display aus").font(.headline)
                Text("Das Licht der Thermostate geht abends aus und morgens wieder an.")
                    .font(.footnote).foregroundStyle(Theme.secondary)
            }
        }
        .tint(Theme.home)
        .card(padding: 16)

        VStack(spacing: 0) {
            timeRow("Aus ab", key: \.offAt)
            Divider().overlay(Theme.line)
            timeRow("An (Mo–Fr)", key: \.onWeekday)
            Divider().overlay(Theme.line)
            timeRow("An (Sa, So)", key: \.onWeekend)
            Divider().overlay(Theme.line)
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text("Helligkeit tagsüber").font(.subheadline.weight(.semibold))
                    Spacer()
                    Text("\(Int((s.dayLevel * 100).rounded())) %").font(.subheadline).monospacedDigit()
                }
                Slider(value: bind(\.dayLevel), in: 0.1...1, step: 0.1)
            }
            .padding(.vertical, 12)
        }
        .padding(.horizontal, 16)
        .background(Theme.card, in: RoundedRectangle(cornerRadius: 18))
        .opacity(s.enabled ? 1 : 0.5)
        .disabled(!s.enabled)

        SectionTitle(title: "Räume")
        VStack(spacing: 0) {
            ForEach(Array(displays.enumerated()), id: \.element.id) { i, d in
                Toggle(isOn: Binding(
                    get: { overview?.schedule.rooms.contains(d.roomId ?? "") ?? false },
                    set: { on in update { sch in
                        sch.rooms.removeAll { $0 == d.roomId }
                        if on, let id = d.roomId { sch.rooms.append(id) }
                    } }
                )) {
                    Text(d.room).font(.subheadline)
                }
                .tint(Theme.home)
                .padding(.vertical, 8)
                if i < displays.count - 1 { Divider().overlay(Theme.line) }
            }
        }
        .padding(.horizontal, 16)
        .background(Theme.card, in: RoundedRectangle(cornerRadius: 18))
        .opacity(s.enabled ? 1 : 0.5)
        .disabled(!s.enabled)
    }

    private func timeRow(_ title: String, key: WritableKeyPath<DisplaySchedule, String>) -> some View {
        DatePicker(title, selection: Binding(
            get: { Self.date(from: overview?.schedule[keyPath: key] ?? "00:00") },
            set: { d in update { $0[keyPath: key] = Self.hhmm(d) } }
        ), displayedComponents: .hourAndMinute)
        .font(.subheadline.weight(.semibold))
        .environment(\.locale, Locale(identifier: "de_DE"))
        .padding(.vertical, 8)
    }

    private func bind<V>(_ key: WritableKeyPath<DisplaySchedule, V>) -> Binding<V> {
        Binding(get: { overview!.schedule[keyPath: key] }, set: { v in update { $0[keyPath: key] = v } })
    }

    private func update(_ change: (inout DisplaySchedule) -> Void) {
        guard var o = overview else { return }
        change(&o.schedule)
        overview = o
        let s = o.schedule
        saveTask?.cancel()
        saveTask = Task {
            try? await Task.sleep(for: .milliseconds(700))
            guard !Task.isCancelled else { return }
            do { try await model.service.saveDisplaySchedule(s) } catch { model.show(error) }
        }
    }

    private func load() async {
        do { overview = try await model.service.displays() } catch { model.show(error) }
    }

    static func date(from s: String) -> Date {
        let p = s.split(separator: ":").compactMap { Int($0) }
        return Calendar.current.date(bySettingHour: p.first ?? 0, minute: p.count > 1 ? p[1] : 0, second: 0, of: .now) ?? .now
    }

    static func hhmm(_ d: Date) -> String {
        let c = Calendar.current.dateComponents([.hour, .minute], from: d)
        return String(format: "%02d:%02d", c.hour ?? 0, c.minute ?? 0)
    }
}

/// Abschnitt im Raum: Display-Helligkeit des Thermostats sofort einstellen.
struct RoomDisplaySection: View {
    @Environment(AppModel.self) private var model
    let roomId: String
    @State private var info: DisplayInfo?
    @State private var schedule: DisplaySchedule?
    @State private var level: Double = 1
    @State private var pending: Task<Void, Never>?

    var body: some View {
        Group {
            if info != nil {
                VStack(alignment: .leading, spacing: 10) {
                    Text("DISPLAY-LICHT").font(.footnote.weight(.semibold)).foregroundStyle(Theme.secondary)
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            Image(systemName: level == 0 ? "sun.min" : "sun.max.fill")
                                .foregroundStyle(level == 0 ? Theme.secondary : Theme.accent)
                                .accessibilityHidden(true)
                            Text(level == 0 ? "Aus" : "\(Int((level * 100).rounded())) %").font(.headline).monospacedDigit()
                            Spacer()
                            ForEach([0.0, 0.5, 1.0], id: \.self) { v in
                                Button(v == 0 ? "Aus" : "\(Int(v * 100)) %") { set(v) }
                                    .font(.footnote.weight(.semibold))
                                    .padding(.horizontal, 10).frame(height: 32)
                                    .background(level == v ? Theme.text : Theme.background, in: Capsule())
                                    .foregroundStyle(level == v ? Theme.background : Theme.text)
                            }
                        }
                        Slider(value: Binding(get: { level }, set: { set($0) }), in: 0...1, step: 0.1)
                            .accessibilityLabel("Display-Helligkeit")
                        if let s = schedule, s.enabled, s.rooms.contains(roomId) {
                            Text("Zeitplan: aus ab \(s.offAt), an Mo–Fr \(s.onWeekday), Sa/So \(s.onWeekend). Von Hand gesetzt gilt bis zum nächsten Wechsel.")
                                .font(.footnote).foregroundStyle(Theme.secondary)
                        }
                    }
                    .card()
                }
            }
        }
        .task { await load() }
    }

    private func set(_ v: Double) {
        level = v
        pending?.cancel()
        pending = Task {
            try? await Task.sleep(for: .milliseconds(600))
            guard !Task.isCancelled else { return }
            do { try await model.service.setDisplay(room: roomId, level: v) } catch { model.show(error) }
        }
    }

    private func load() async {
        // Kennt der Server die Funktion noch nicht, bleibt der Abschnitt einfach weg.
        guard let o = try? await model.service.displays(), o.supported != false,
              let d = o.displays.first(where: { $0.roomId == roomId }) else { return }
        info = d
        schedule = o.schedule
        level = d.level ?? 1
    }
}
