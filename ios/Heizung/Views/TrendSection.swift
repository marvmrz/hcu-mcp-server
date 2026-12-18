import Charts
import SwiftUI

/// Verlauf eines Raums: Ist- und Solltemperatur, darunter wann das Ventil offen war.
/// Zwei getrennte Diagramme (keine zweite y-Achse), gleiche Zeitachse.
struct TrendSection: View {
    @Environment(AppModel.self) private var model
    let roomId: String

    @State private var hours = 24
    @State private var history: RoomHistory?
    @State private var failed = false
    @State private var selected: Date?
    // Zoom mit zwei Fingern: sichtbare Spanne in Sekunden, linker Rand, Ende des Zeitraums
    @State private var visible: TimeInterval = 24 * 3600
    @State private var zoomBase: TimeInterval?
    @State private var scrollX = Date()
    @State private var end = Date()

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("VERLAUF").font(.footnote.weight(.semibold)).foregroundStyle(Theme.secondary)
                Spacer()
                Picker("Zeitraum", selection: $hours) {
                    Text("24 h").tag(24)
                    Text("3 T").tag(72)
                    Text("7 T").tag(168)
                }
                .pickerStyle(.segmented)
                .frame(width: 180)
            }

            VStack(alignment: .leading, spacing: 12) {
                if let h = history, h.points.count > 1 {
                    verdictRow(h)
                    legend
                    Group {
                        tempChart(h.points)
                        Text("Ventil").font(.caption.weight(.semibold)).foregroundStyle(Theme.secondary)
                        valveChart(h.points)
                    }
                    .simultaneousGesture(zoom)
                    .onTapGesture(count: 2) { withAnimation { resetZoom() } }
                    if let s = h.stats { statsRow(s) }
                    ForEach(h.findings ?? [], id: \.self) { f in
                        Label { MarkdownText(text: f, selectable: false) } icon: { Image(systemName: "lightbulb") }
                            .font(.footnote)
                            .foregroundStyle(Theme.text)
                    }
                } else if failed {
                    Text("Noch keine Aufzeichnung vorhanden.").font(.footnote).foregroundStyle(Theme.secondary)
                } else {
                    ProgressView().frame(maxWidth: .infinity, minHeight: 120)
                }
            }
            .card()
        }
        .task(id: hours) { await load() }
    }

    // MARK: Teile

    private var legend: some View {
        HStack(spacing: 14) {
            HStack(spacing: 5) {
                Capsule().fill(Theme.accent).frame(width: 16, height: 3)
                Text("Ist")
            }
            HStack(spacing: 5) {
                Capsule().fill(Theme.cool).frame(width: 16, height: 3)
                Text("Soll")
            }
        }
        .font(.caption).foregroundStyle(Theme.secondary)
        .accessibilityHidden(true)
    }

    private func tempChart(_ points: [RoomHistory.Point]) -> some View {
        let values = points.flatMap { [$0.actual, $0.target].compactMap { $0 } }
        let lo = (values.min() ?? 18).rounded(.down) - 0.5
        let hi = (values.max() ?? 22).rounded(.up) + 0.5
        let sel = selected.flatMap { d in points.min { abs($0.t.timeIntervalSince(d)) < abs($1.t.timeIntervalSince(d)) } }

        return Chart {
            ForEach(points) { p in
                if let target = p.target {
                    LineMark(x: .value("Zeit", p.t), y: .value("°C", target), series: .value("Reihe", "Soll"))
                        .interpolationMethod(.stepEnd)
                        .foregroundStyle(Theme.cool)
                        .lineStyle(StrokeStyle(lineWidth: 2, dash: [5, 4]))
                }
            }
            ForEach(points) { p in
                if let actual = p.actual {
                    LineMark(x: .value("Zeit", p.t), y: .value("°C", actual), series: .value("Reihe", "Ist"))
                        .interpolationMethod(.monotone)
                        .foregroundStyle(Theme.accent)
                        .lineStyle(StrokeStyle(lineWidth: 2))
                }
            }
            if let sel {
                RuleMark(x: .value("Zeit", sel.t))
                    .foregroundStyle(Theme.secondary.opacity(0.5))
                    .annotation(position: .top, spacing: 4, overflowResolution: .init(x: .fit(to: .chart), y: .disabled)) {
                        tooltip(sel)
                    }
            }
        }
        .chartYScale(domain: lo...hi)
        .chartXScale(domain: range)
        .chartScrollableAxes(.horizontal)
        .chartXVisibleDomain(length: visible)
        .chartScrollPosition(x: $scrollX)
        .chartXAxis { xAxis }
        .chartYAxis {
            AxisMarks(position: .leading, values: .automatic(desiredCount: 4)) { v in
                AxisGridLine().foregroundStyle(Theme.line)
                AxisValueLabel { if let d = v.as(Double.self) { Text("\(Int(d))°") } }
            }
        }
        .chartXSelection(value: $selected)
        .frame(height: 180)
        .accessibilityLabel("Temperaturverlauf")
    }

    private func valveChart(_ points: [RoomHistory.Point]) -> some View {
        Chart {
            ForEach(points) { p in
                AreaMark(x: .value("Zeit", p.t), y: .value("Ventil", (p.valve ?? 0) * 100))
                    .interpolationMethod(.stepEnd)
                    .foregroundStyle(Theme.accent.opacity(0.35))
            }
        }
        .chartYScale(domain: 0...100)
        .chartXScale(domain: range)
        .chartScrollableAxes(.horizontal)
        .chartXVisibleDomain(length: visible)
        .chartScrollPosition(x: $scrollX)
        .chartYAxis {
            AxisMarks(position: .leading, values: [0, 100]) { v in
                AxisValueLabel { if let d = v.as(Double.self) { Text(d == 0 ? "zu" : "auf") } }
            }
        }
        .chartXAxis { xAxis }
        .frame(height: 56)
        .accessibilityLabel("Ventilöffnung")
    }

    private var xAxis: some AxisContent {
        let h = visible / 3600
        let unit: Calendar.Component = h <= 30 ? .hour : .day
        let count = h <= 3 ? 1 : h <= 8 ? 2 : h <= 30 ? 6 : h <= 80 ? 1 : 2
        return AxisMarks(values: .stride(by: unit, count: count)) { _ in
            AxisGridLine().foregroundStyle(Theme.line)
            if h <= 30 {
                AxisValueLabel(format: .dateTime.hour(.twoDigits(amPM: .omitted)).locale(Locale(identifier: "de_DE")))
            } else {
                AxisValueLabel(format: .dateTime.weekday(.abbreviated).day().locale(Locale(identifier: "de_DE")))
            }
        }
    }

    /// Immer der ganze gewählte Zeitraum, auch wenn erst wenige Stunden aufgezeichnet sind.
    private var range: ClosedRange<Date> {
        end.addingTimeInterval(-Double(hours) * 3600)...end
    }

    private var full: TimeInterval { Double(hours) * 3600 }

    /// Zwei Finger auseinander = hineinzoomen (bis 1 Stunde), zusammen = heraus. Mitte bleibt stehen.
    private var zoom: some Gesture {
        MagnifyGesture()
            .onChanged { v in
                let base = zoomBase ?? visible
                if zoomBase == nil { zoomBase = visible }
                let center = scrollX.addingTimeInterval(visible / 2)
                let new = min(full, max(3600, base / v.magnification))
                visible = new
                let lead = center.addingTimeInterval(-new / 2)
                scrollX = min(max(lead, range.lowerBound), end.addingTimeInterval(-new))
            }
            .onEnded { _ in zoomBase = nil }
    }

    private func resetZoom() {
        visible = full
        scrollX = range.lowerBound
    }

    private func tooltip(_ p: RoomHistory.Point) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(p.t.formatted(.dateTime.weekday(.abbreviated).hour().minute().locale(Locale(identifier: "de_DE"))))
                .font(.caption2).foregroundStyle(Theme.secondary)
            Text("Ist \(Format.temp(p.actual)) °C · Soll \(Format.temp(p.target)) °C").font(.caption.weight(.semibold))
            if let v = p.valve { Text("Ventil \(Int((v * 100).rounded())) %").font(.caption2).foregroundStyle(Theme.secondary) }
        }
        .padding(8)
        .background(Theme.card, in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.line))
        .foregroundStyle(Theme.text)
    }

    @ViewBuilder
    private func verdictRow(_ h: RoomHistory) -> some View {
        if let v = h.verdict {
            let ok = v == "ok"
            Label(ok ? "Regelung passt" : "Auffällig: \(v)", systemImage: ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(ok ? Theme.home : Theme.accent)
        } else {
            Label("Noch zu wenig Daten für eine Bewertung", systemImage: "hourglass")
                .font(.subheadline)
                .foregroundStyle(Theme.secondary)
        }
    }

    private func statsRow(_ s: RoomHistory.Stats) -> some View {
        HStack(spacing: 0) {
            stat("im Ziel", s.inBand.map { "\(Int(($0 * 100).rounded())) %" })
            stat("max. drüber", s.maxOver.map { "\(Format.temp($0)) °C" })
            stat("max. drunter", s.maxUnder.map { "\(Format.temp($0)) °C" })
            stat("Ventil auf", s.valveOnShare.map { "\(Int(($0 * 100).rounded())) %" })
        }
    }

    private func stat(_ label: String, _ value: String?) -> some View {
        VStack(spacing: 2) {
            Text(value ?? "–").font(.subheadline.weight(.semibold)).monospacedDigit()
            Text(label).font(.caption2).foregroundStyle(Theme.secondary)
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .combine)
    }

    private func load() async {
        failed = false
        end = Date()
        resetZoom()
        do {
            history = try await model.service.history(room: roomId, hours: hours)
        } catch {
            history = nil
            failed = true
        }
    }
}
