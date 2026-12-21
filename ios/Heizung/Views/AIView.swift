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

                    if model.home?.vacation.active == true, let v = model.home?.vacation.until {
                        Label("Urlaub bis \(Format.day(v)), alle Räume \(Format.temp(model.home?.vacation.temperature ?? 17)) °C. Der Heizplan ist bis dahin ausgesetzt.", systemImage: "suitcase")
                            .font(.footnote)
                            .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                            .background(Theme.coolSoft, in: RoundedRectangle(cornerRadius: 14))
                    } else if !o.next.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            Text("HEIZPLAN, NÄCHSTE 24 STUNDEN").font(.caption.weight(.semibold)).foregroundStyle(Theme.inkAccent)
                            ForEach(o.next.prefix(8)) { n in
                                HStack(alignment: .top, spacing: 12) {
                                    Text(Format.time(n.time)).font(.subheadline.weight(.semibold)).frame(width: 48, alignment: .leading)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text([n.room, n.temperature.map { "\(Format.temp($0)) °C" }].compactMap { $0 }.joined(separator: " → "))
                                            .font(.subheadline.weight(.semibold))
                                        if let r = n.reason { MarkdownText(text: r, selectable: false).font(.footnote).foregroundStyle(Color(hex: 0xBDB8AE)) }
                                    }
                                }
                                .foregroundStyle(.white)
                            }
                        }
                        .padding(16)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Theme.ink, in: RoundedRectangle(cornerRadius: 18))
                    }

                    if let rs = o.reminders, !rs.isEmpty {
                        SectionTitle(title: "Erinnerungen")
                        VStack(alignment: .leading, spacing: 10) {
                            ForEach(rs) { r in
                                HStack(alignment: .firstTextBaseline, spacing: 10) {
                                    Image(systemName: "bell").foregroundStyle(Theme.accent)
                                    VStack(alignment: .leading, spacing: 2) {
                                        MarkdownText(text: r.task, selectable: false).font(.subheadline)
                                        Text(r.due.formatted(.dateTime.weekday(.abbreviated).day().month().hour().minute().locale(Locale(identifier: "de_DE"))))
                                            .font(.caption).foregroundStyle(Theme.secondary)
                                    }
                                }
                            }
                        }
                        .card()
                    }

                    if let reports = o.reports, !reports.isEmpty {
                        SectionTitle(title: "Berichte der KI")
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(reports.prefix(5))) { r in
                                DisclosureGroup {
                                    MarkdownText(text: r.text, selectable: true).font(.footnote).padding(.vertical, 6)
                                } label: {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(r.task ?? "Bericht").font(.subheadline.weight(.semibold)).lineLimit(1)
                                        Text(Format.relative(r.at)).font(.caption).foregroundStyle(Theme.secondary)
                                    }
                                }
                                .padding(.vertical, 8)
                            }
                        }
                        .card()
                    }

                    if let notes = o.notes, !notes.isEmpty {
                        SectionTitle(title: "Was sich die KI gemerkt hat")
                        VStack(alignment: .leading, spacing: 8) {
                            ForEach(notes) { n in
                                Label { MarkdownText(text: n.text, selectable: false) } icon: { Image(systemName: "bookmark") }
                                    .font(.footnote)
                            }
                        }
                        .card()
                    }

                    if let reg = o.regulation, !reg.isEmpty {
                        SectionTitle(title: "Regelung (48 h)")
                        VStack(spacing: 0) {
                            ForEach(Array(reg.enumerated()), id: \.offset) { i, r in
                                NavigationLink {
                                    RoomView(roomId: r.roomId, name: r.room)
                                } label: {
                                    RegulationRow(item: r)
                                }
                                .buttonStyle(.plain)
                                if i < reg.count - 1 { Divider().overlay(Theme.line) }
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

private struct RegulationRow: View {
    var item: AIOverview.Regulation

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: icon)
                .foregroundStyle(color)
                .frame(width: 22)
            VStack(alignment: .leading, spacing: 3) {
                HStack {
                    Text(item.room).font(.subheadline.weight(.semibold))
                    Spacer()
                    Text(label).font(.footnote.weight(.semibold)).foregroundStyle(color)
                }
                if let f = item.findings?.first {
                    MarkdownText(text: f, selectable: false).font(.footnote).foregroundStyle(Theme.secondary)
                }
            }
            Image(systemName: "chevron.right").font(.caption).foregroundStyle(Theme.secondary)
        }
        .padding(.vertical, 12)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private var label: String {
        switch item.verdict {
        case "ok": "passt"
        case nil: "zu wenig Daten"
        case let v?: v
        }
    }
    private var icon: String {
        switch item.verdict {
        case "ok": "checkmark.circle.fill"
        case nil: "hourglass"
        default: "exclamationmark.triangle.fill"
        }
    }
    private var color: Color {
        switch item.verdict {
        case "ok": Theme.home
        case nil: Theme.secondary
        default: Theme.accent
        }
    }
}
