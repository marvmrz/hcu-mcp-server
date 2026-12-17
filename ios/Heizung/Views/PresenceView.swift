import CoreLocation
import SwiftUI

struct PresenceView: View {
    @Environment(AppModel.self) private var model
    @State private var settings: PresenceSettings?
    @State private var saveTask: Task<Void, Never>?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    ErrorBanner()
                    people
                    Text("Jede Person meldet nur „zu Hause“, „unterwegs“ oder „auf dem Heimweg“. Es wird kein Standortverlauf gespeichert.")
                        .font(.footnote).foregroundStyle(Theme.secondary)

                    SectionTitle(title: "Dieses iPhone")
                    thisPhone

                    if let settings {
                        SectionTitle(title: "Regeln für die KI")
                        rules(settings)
                        Text("Kein Boost: Bei Fußbodenheizung hebt die KI früh und sanft an, statt kurz voll aufzudrehen.")
                            .font(.footnote).foregroundStyle(Theme.secondary)
                    }

                    SectionTitle(title: "Zugang")
                    VStack(alignment: .leading, spacing: 10) {
                        Text(model.deviceName ?? "Dieses iPhone").font(.headline)
                        Text("Der Zugang liegt im Schlüsselbund dieses iPhones, die App öffnet sich nur mit Face ID.")
                            .font(.footnote).foregroundStyle(Theme.secondary)
                        Button("Abmelden", role: .destructive) { model.signOut() }.font(.callout.weight(.semibold))
                    }
                    .card(padding: 16)
                }
                .padding(20)
            }
            .refreshable { await model.refresh(); await loadSettings() }
            .screen("Anwesenheit")
            .task { await loadSettings() }
        }
    }

    @ViewBuilder
    private var people: some View {
        if let list = model.home?.presence.people, !list.isEmpty {
            VStack(spacing: 0) {
                ForEach(Array(list.enumerated()), id: \.element.id) { i, p in
                    HStack(spacing: 12) {
                        Text(String(p.name.prefix(1))).font(.headline)
                            .frame(width: 40, height: 40)
                            .background(p.state == .home ? Theme.home : Theme.line, in: Circle())
                            .foregroundStyle(p.state == .home ? .white : Theme.secondary)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(p.name).font(.headline)
                            (Text(p.state.label).foregroundStyle(p.state == .home ? Theme.home : Theme.secondary)
                                + Text(p.since.map { " · seit \(Format.time($0))" } ?? "").foregroundStyle(Theme.secondary))
                                .font(.footnote)
                        }
                        Spacer()
                    }
                    .padding(.vertical, 10)
                    if i < list.count - 1 { Divider().overlay(Theme.line) }
                }
            }
            .padding(.horizontal, 16)
            .background(Theme.card, in: RoundedRectangle(cornerRadius: 18))
        } else {
            Text("Noch meldet niemand seine Anwesenheit.").font(.subheadline).card()
        }
    }

    @ViewBuilder
    private var thisPhone: some View {
        let monitor = model.presence
        VStack(alignment: .leading, spacing: 10) {
            if monitor.homeLocation == nil {
                Text("Damit die Heizung weiß, ob du da bist, merkt sich die App einmal, wo die Wohnung ist. Mach das am besten, während du zu Hause bist.")
                    .font(.footnote).foregroundStyle(Theme.secondary)
                Button("Aktuellen Ort als Zuhause speichern") { monitor.useCurrentLocationAsHome() }
                    .font(.callout.weight(.semibold))
            } else if monitor.authorization != .authorizedAlways {
                Text("Für die Anwesenheit im Hintergrund braucht die App beim Standort „Immer“.")
                    .font(.footnote).foregroundStyle(Theme.secondary)
                Button("Einstellungen öffnen") {
                    if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                }
                .font(.callout.weight(.semibold))
            } else {
                Label("Anwesenheit aktiv", systemImage: "checkmark.circle.fill").foregroundStyle(Theme.home).font(.headline)
                if let last = monitor.lastState { Text("Zuletzt gemeldet: \(last.label)").font(.footnote).foregroundStyle(Theme.secondary) }
                Button("Zuhause neu festlegen") { monitor.useCurrentLocationAsHome() }.font(.callout)
            }
        }
        .card(padding: 16)
        .onChange(of: monitor.isActive) { _, active in
            if active { monitor.configure(preheatKm: settings?.preheatKm ?? 20) }
        }
    }

    private func rules(_ s: PresenceSettings) -> some View {
        VStack(spacing: 0) {
            StepRow(title: "Absenkung", hint: "wenn alle weg sind", value: "\(Format.temp(s.dropC)) °C",
                    dec: { update { $0.dropC = max(0.5, $0.dropC - 0.5) } }, inc: { update { $0.dropC = min(3, $0.dropC + 0.5) } })
            Divider().overlay(Theme.line)
            StepRow(title: "Wartezeit", hint: "bevor abgesenkt wird", value: waitLabel(s.waitMin),
                    dec: { update { $0.waitMin = max(15, $0.waitMin - 15) } }, inc: { update { $0.waitMin = min(360, $0.waitMin + 15) } })
            Divider().overlay(Theme.line)
            StepRow(title: "Vorheizen ab", hint: "Entfernung auf dem Heimweg", value: "\(s.preheatKm) km",
                    dec: { update { $0.preheatKm = max(5, $0.preheatKm - 5) } }, inc: { update { $0.preheatKm = min(80, $0.preheatKm + 5) } })
        }
        .padding(.horizontal, 16)
        .background(Theme.card, in: RoundedRectangle(cornerRadius: 18))
    }

    private func waitLabel(_ m: Int) -> String {
        m < 60 ? "\(m) Min" : m % 60 == 0 ? "\(m / 60) Std" : "\(m / 60) Std \(m % 60)"
    }

    private func update(_ change: (inout PresenceSettings) -> Void) {
        guard var s = settings else { return }
        change(&s)
        settings = s
        saveTask?.cancel()
        saveTask = Task {
            try? await Task.sleep(for: .milliseconds(800))
            guard !Task.isCancelled else { return }
            do { try await model.service.savePresenceSettings(s) } catch { model.show(error) }
            model.presence.configure(preheatKm: s.preheatKm)
        }
    }

    private func loadSettings() async {
        do {
            let s = try await model.service.presenceSettings()
            settings = s
            model.presence.configure(preheatKm: s.preheatKm)
        } catch {
            model.show(error)
        }
    }
}

private struct StepRow: View {
    var title: String
    var hint: String
    var value: String
    var dec: () -> Void
    var inc: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.subheadline.weight(.semibold))
                Text(hint).font(.footnote).foregroundStyle(Theme.secondary)
            }
            Spacer()
            RoundButton(symbol: "minus", label: "\(title) weniger", fg: Theme.text, bg: Theme.background, size: 44, action: dec)
            Text(value).font(.subheadline.weight(.semibold)).frame(minWidth: 64).monospacedDigit()
            RoundButton(symbol: "plus", label: "\(title) mehr", fg: Theme.text, bg: Theme.background, size: 44, action: inc)
        }
        .padding(.vertical, 10)
    }
}
