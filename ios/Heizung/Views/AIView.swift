import SwiftUI

struct AIView: View {
    @Environment(AppModel.self) private var model
    var embedded = false
    @State private var overview: AIOverview?

    var body: some View {
        if embedded {
            content
        } else {
            NavigationStack { content }
        }
    }

    private var content: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                ErrorBanner()
                if let o = overview {
                    Toggle(isOn: Binding(get: { o.enabled }, set: setEnabled)) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("KI managt die Heizung").font(.headline)
                            Text(o.enabled ? "Plant regelmäßig neu und passt den Heizplan an." : "Pausiert. Es gilt nur der Heizplan.")
                                .font(.footnote).foregroundStyle(Theme.secondary)
                        }
                    }
                    .tint(Theme.home)
                    .card(padding: 16)

                    if o.hasKey == false {
                        Text("Im Server ist noch kein Claude-API-Schlüssel hinterlegt (HCUweb, Plugin-Einstellungen). Bis dahin plant die KI nicht.")
                            .font(.footnote).foregroundStyle(Theme.accent)
                            .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                            .background(Theme.accentSoft, in: RoundedRectangle(cornerRadius: 14))
                    }

                    if !o.next.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            Text("HEIZPLAN, NÄCHSTE 24 STUNDEN").font(.caption.weight(.semibold)).foregroundStyle(Theme.inkAccent)
                            ForEach(o.next.prefix(8)) { n in
                                HStack(alignment: .top, spacing: 12) {
                                    Text(Format.time(n.time)).font(.subheadline.weight(.semibold)).frame(width: 48, alignment: .leading)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text([n.room, n.temperature.map { "\(Format.temp($0)) °C" }].compactMap { $0 }.joined(separator: " → "))
                                            .font(.subheadline.weight(.semibold))
                                        if let r = n.reason { Text(r).font(.footnote).foregroundStyle(Color(hex: 0xBDB8AE)) }
                                    }
                                }
                                .foregroundStyle(.white)
                            }
                        }
                        .padding(16)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Theme.ink, in: RoundedRectangle(cornerRadius: 18))
                    }

                    SectionTitle(title: "Entscheidungen", trailing: "\(o.log.count) Einträge")
                    if o.log.isEmpty {
                        Text("Noch keine Änderungen.").font(.subheadline).foregroundStyle(Theme.secondary).card()
                    } else {
                        VStack(spacing: 0) {
                            ForEach(Array(o.log.enumerated()), id: \.offset) { i, l in
                                HStack(alignment: .top, spacing: 12) {
                                    Text(Format.time(l.time)).font(.footnote).foregroundStyle(Theme.secondary).frame(width: 48, alignment: .leading)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(l.change).font(.footnote.weight(.semibold))
                                        if let r = l.reason { Text(r).font(.footnote).foregroundStyle(Theme.secondary) }
                                    }
                                    Spacer(minLength: 0)
                                }
                                .padding(.vertical, 10)
                                if i < o.log.count - 1 { Divider().overlay(Theme.line) }
                            }
                        }
                        .padding(.horizontal, 16)
                        .background(Theme.card, in: RoundedRectangle(cornerRadius: 18))
                    }

                    if let offsets = o.offsets, !offsets.isEmpty {
                        SectionTitle(title: "Offset-Check")
                        VStack(spacing: 0) {
                            ForEach(Array(offsets.enumerated()), id: \.offset) { i, c in
                                OffsetRow(check: c)
                                if i < offsets.count - 1 { Divider().overlay(Theme.line) }
                            }
                        }
                        .padding(.horizontal, 16)
                        .background(Theme.card, in: RoundedRectangle(cornerRadius: 18))
                        Text("Sag der KI im Chat, was ein Thermometer im Raum zeigt (z. B. „Im Bad zeigt das Thermometer 19,5“). Nach ein paar Messungen empfiehlt sie einen Offset. Einstellen musst du ihn in der Homematic IP App am Thermostat.")
                            .font(.footnote).foregroundStyle(Theme.secondary)
                    }

                    VStack(alignment: .leading, spacing: 4) {
                        Text("Grenzen der KI").font(.subheadline.weight(.semibold))
                        Text("Heizung: \(Format.temp(o.limits.min))–\(Format.temp(o.limits.max)) °C, höchstens \(Format.temp(o.limits.maxStep)) °C je Schritt. Licht, Rollläden, Klima: noch nicht freigegeben.")
                            .font(.footnote).foregroundStyle(Theme.secondary)
                    }
                    .card()
                } else {
                    ProgressView().frame(maxWidth: .infinity, minHeight: 200)
                }

                NavigationLink { ChatView() } label: {
                    HStack {
                        Text("Sag der KI, was du möchtest …").foregroundStyle(Theme.secondary)
                        Spacer()
                        Image(systemName: "arrow.up").font(.callout.weight(.bold)).foregroundStyle(.white)
                            .frame(width: 36, height: 36).background(Theme.accent, in: Circle())
                    }
                    .padding(.leading, 18).padding(.trailing, 6).frame(height: 48)
                    .background(Theme.card, in: Capsule())
                    .overlay(Capsule().stroke(Theme.line))
                }
                .padding(.top, 6)
            }
            .padding(20)
        }
        .refreshable { await load() }
        .screen("KI-Regelung")
        .task { await load() }
    }

    private func setEnabled(_ on: Bool) {
        Task {
            await model.perform { try await model.service.setAI(enabled: on) }
            await load()
        }
    }

    private func load() async {
        do { overview = try await model.service.ai() } catch { model.show(error) }
    }
}

private struct OffsetRow: View {
    var check: AIOverview.OffsetCheck

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(check.room).font(.subheadline.weight(.semibold))
                Text(detail).font(.footnote).foregroundStyle(Theme.secondary)
            }
            Spacer()
            if let r = check.recommend, abs(r - (check.current ?? 0)) >= 0.3 {
                Text("\(r > 0 ? "+" : "")\(Format.temp(r)) °C")
                    .font(.footnote.weight(.semibold))
                    .padding(.horizontal, 10).padding(.vertical, 5)
                    .background(Theme.accentSoft, in: Capsule())
                    .foregroundStyle(Theme.accent)
                    .accessibilityLabel("Empfohlener Offset \(Format.temp(r)) Grad")
            } else if (check.measurements ?? 0) > 0 {
                Image(systemName: "checkmark.circle.fill").foregroundStyle(Theme.home).accessibilityLabel("passt")
            }
        }
        .padding(.vertical, 10)
    }

    private var detail: String {
        let n = check.measurements ?? 0
        var parts = ["Offset jetzt \(Format.temp(check.current ?? 0)) °C"]
        if n == 0 {
            parts.append("noch keine Vergleichsmessung")
        } else {
            parts.append("\(n) Messung\(n == 1 ? "" : "en")")
            if let d = check.difference { parts.append("Raum \(d >= 0 ? "+" : "")\(Format.temp(d)) °C zum Thermostat") }
        }
        return parts.joined(separator: " · ")
    }
}
