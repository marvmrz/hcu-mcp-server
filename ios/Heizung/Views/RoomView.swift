import SwiftUI

struct RoomView: View {
    @Environment(AppModel.self) private var model
    let roomId: String
    let name: String

    @State private var room: Room?
    @State private var target: Double = 20
    @State private var pending: Task<Void, Never>?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                ErrorBanner()
                if let room {
                    Text(details(room)).font(.subheadline).foregroundStyle(Theme.secondary)

                    Text("HEIZUNG").font(.footnote.weight(.semibold)).foregroundStyle(Theme.secondary)
                    targetCard(room)

                    if room.mode == .manual {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("Von Hand gesetzt" + (room.manualUntil.map { ", gilt bis \(Format.time($0))" } ?? "") + ". Danach plant wieder der Heizplan und die KI.")
                            Button("Jetzt zurück zum Plan") {
                                Task { await model.perform { try await model.service.setAuto(room: roomId) }; await load() }
                            }
                            .font(.callout.weight(.semibold))
                        }
                        .font(.footnote)
                        .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                        .background(Theme.accentSoft, in: RoundedRectangle(cornerRadius: 14))
                    }

                    if model.home?.vacation.active == true, let v = model.home?.vacation.until {
                        Label("Urlaub bis \(Format.day(v)), alle Räume \(Format.temp(model.home?.vacation.temperature ?? 17)) °C. Der Heizplan ist bis dahin ausgesetzt.", systemImage: "suitcase")
                            .font(.footnote)
                            .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                            .background(Theme.coolSoft, in: RoundedRectangle(cornerRadius: 14))
                    } else if let today = room.today, !today.isEmpty {
                        PlanBar(slots: today)
                    }

                    TrendSection(roomId: roomId)

                    RoomDisplaySection(roomId: roomId)

                } else {
                    ProgressView().frame(maxWidth: .infinity, minHeight: 200)
                }
            }
            .padding(20)
        }
        .refreshable { await load() }
        .screen(name)
        .task { await load() }
    }

    private func details(_ r: Room) -> String {
        var parts = ["Jetzt \(Format.temp(r.actual)) °C"]
        if let h = r.humidity { parts.append("Luftfeuchte \(Int(h)) %") }
        if let c = r.co2 { parts.append("CO₂ \(Int(c)) ppm") }
        return parts.joined(separator: " · ")
    }

    private func targetCard(_ r: Room) -> some View {
        VStack(spacing: 14) {
            Text("ZIELTEMPERATUR").font(.footnote.weight(.medium)).foregroundStyle(Theme.secondary)
            HStack(spacing: 22) {
                RoundButton(symbol: "minus", label: "Kälter", fg: Theme.cool, bg: Theme.coolSoft) { change(-0.5) }
                HStack(alignment: .firstTextBaseline, spacing: 2) {
                    Text(Format.temp(target)).font(.system(size: 60, weight: .semibold)).monospacedDigit()
                    Text("°C").font(.title2).foregroundStyle(Theme.secondary)
                }
                .frame(minWidth: 150)
                .accessibilityElement(children: .combine)
                RoundButton(symbol: "plus", label: "Wärmer", fg: Theme.accent, bg: Theme.accentSoft) { change(0.5) }
            }
            Text(eta(r)).font(.footnote).foregroundStyle(Theme.secondary).multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 22)
        .background(Theme.card, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
    }

    /// Fußbodenheizung ist träge: grobe Schätzung, wann der Wert erreicht ist (ca. 1,5 h pro Grad).
    private func eta(_ r: Room) -> String {
        guard let actual = r.actual else { return "" }
        let diff = target - actual
        if abs(diff) < 0.3 { return "Wert ist praktisch erreicht." }
        if diff < 0 { return "Kühlt langsam ab, die Heizung bleibt aus." }
        let hours = max(0.5, diff * 1.5)
        return "Fußbodenheizung: ca. \(Format.temp(hours)) Std., bis \(Format.temp(target)) °C erreicht sind."
    }

    private func change(_ delta: Double) {
        target = min(25, max(5, target + delta))
        // Kurz warten, damit mehrere Tipper eine einzige Änderung ergeben.
        pending?.cancel()
        let value = target
        pending = Task {
            try? await Task.sleep(for: .milliseconds(800))
            guard !Task.isCancelled else { return }
            await model.perform { try await model.service.setTarget(room: roomId, temperature: value) }
            await load()
        }
    }

    private func load() async {
        do {
            let r = try await model.service.room(roomId)
            room = r
            if pending == nil || pending?.isCancelled == true { target = r.target ?? target }
        } catch {
            model.show(error)
        }
    }
}

/// Tagesplan als Balken von 0 bis 24 Uhr.
struct PlanBar: View {
    var slots: [Room.Slot]

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Plan für heute").font(.subheadline.weight(.semibold))
            GeometryReader { geo in
                HStack(spacing: 0) {
                    ForEach(slots) { s in
                        Text(Format.temp(s.temp) + "°")
                            .font(.caption2.weight(.semibold))
                            .lineLimit(1).minimumScaleFactor(0.6)
                            .frame(width: max(0, geo.size.width * fraction(s)), height: 28)
                            .background(color(s.temp))
                            .foregroundStyle(s.temp >= 21 ? Color.white : Color(hex: 0x1C1B19))
                    }
                }
                .clipShape(RoundedRectangle(cornerRadius: 8))
            }
            .frame(height: 28)
            HStack {
                ForEach(["0", "6", "12", "18", "24 Uhr"], id: \.self) { t in
                    Text(t).frame(maxWidth: .infinity, alignment: t == "0" ? .leading : t == "24 Uhr" ? .trailing : .center)
                }
            }
            .font(.caption2).foregroundStyle(Theme.secondary)
        }
        .card()
    }

    private func minutes(_ s: String) -> Double {
        let p = s.split(separator: ":").compactMap { Double($0) }
        return p.count == 2 ? p[0] * 60 + p[1] : 0
    }

    private func fraction(_ s: Room.Slot) -> Double {
        // "00:00" als Ende heißt Mitternacht (Tagesende)
        let end = minutes(s.to) <= minutes(s.from) ? 1440 : minutes(s.to)
        return max(0, end - minutes(s.from)) / 1440
    }

    private func color(_ t: Double) -> Color {
        t >= 21.5 ? Theme.accent : t >= 21 ? Color(hex: 0xD06A35) : t >= 19.5 ? Color(hex: 0xF2C3A6) : Color(hex: 0xBCD0E8)
    }
}
