import Charts
import CoreLocation
import MapKit
import SwiftUI

/// Wetter an der Wohnung: HCU-Messung, DWD-Vorhersage, Warnungen, Regenradar und der Bezug zur Heizung.
struct WeatherView: View {
    @Environment(AppModel.self) private var model

    @State private var home: HomeWeather?
    @State private var hours: [BSWeather] = []
    @State private var nowObs: BSWeather?
    @State private var alerts: [BSAlert] = []
    @State private var place: String?
    @State private var nowcast: [NowcastPoint] = []
    @State private var daily: DailyOverview?
    @State private var past: [BSWeather] = []
    @State private var problem: String?
    @State private var loading = false

    @State private var layers: Set<DWDLayer> = [.radar]
    @State private var expandedAlert: String?
    @State private var warnImage: UIImage?
    @State private var mapLoading = false
    @State private var mapError: String?
    @State private var radar: RadarFrames?
    @State private var renderer: RadarRenderer?
    @State private var frame = 0
    @State private var playing = false

    private var location: CLLocationCoordinate2D? {
        if let l = home?.location { return .init(latitude: l.lat, longitude: l.lon) }
        if let h = model.presence.homeLocation { return h }
        if model.isDemo { return .init(latitude: 52.52, longitude: 13.40) }
        return nil
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    hero
                    if !alerts.isEmpty { alertsSection }
                    if nowcast.contains(where: { $0.mmPerHour > 0.05 }) { nowcastSection }
                    if !hours.isEmpty { hourlySection }
                    if !hours.isEmpty || !(home?.history ?? []).isEmpty { tempChartSection }
                    if !hours.isEmpty { daysSection }
                    if location != nil { radarSection }
                    if !dayRows.isEmpty { heatingSection(dayRows) }
                    if let problem {
                        Text(problem).font(.footnote).foregroundStyle(Theme.secondary)
                    }
                    Text("Wetterdaten: Deutscher Wetterdienst (über Bright Sky), Messung vor Ort: HCU")
                        .font(.caption2).foregroundStyle(Theme.secondary)
                        .frame(maxWidth: .infinity)
                        .padding(.top, 4)
                }
                .padding(16)
            }
            .screen("Wetter")
            .refreshable { loadToken += 1; await load() }
            .task { await load() }
        }
    }

    // MARK: Oben: jetzt

    private var currentTemp: Double? { home?.current?.temp ?? nowObs?.temperature }
    private var currentIcon: String? {
        let night = home?.current?.daytime == "NIGHT"
        return WeatherIcon.fromHCU(home?.current?.condition, night: night) ?? nowObs?.icon ?? hours.first { $0.timestamp >= .now.addingTimeInterval(-3600) }?.icon
    }
    private var today: ForecastDay? { ForecastDay.from(hours).first { Calendar.current.isDateInToday($0.date) } }

    private var hero: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(place ?? home?.location?.name ?? "Zuhause").font(.subheadline.weight(.semibold)).foregroundStyle(Theme.inkAccent)
                    Text(currentTemp.map { "\(Format.temp($0))°" } ?? "–")
                        .font(.system(size: 64, weight: .semibold)).monospacedDigit()
                        .foregroundStyle(.white)
                    Text(WeatherIcon.label(currentIcon)).font(.headline).foregroundStyle(.white)
                }
                Spacer()
                Image(systemName: WeatherIcon.symbol(currentIcon))
                    .symbolRenderingMode(.multicolor)
                    .font(.system(size: 56))
                    .accessibilityHidden(true)
            }
            HStack(spacing: 0) {
                heroStat("Tief", (home?.current?.minToday ?? today?.min).map { "\(Format.temp($0))°" })
                heroStat("Hoch", (home?.current?.maxToday ?? today?.max).map { "\(Format.temp($0))°" })
                heroStat("Feuchte", (home?.current?.humidity ?? nowObs?.relative_humidity).map { "\(Int($0)) %" })
                heroStat("Wind", (home?.current?.wind ?? nowObs?.wind_speed).map { "\(Int($0.rounded())) km/h" })
            }
            if let at = home?.current?.at {
                Text("Gemessen an der Wohnung, \(Format.relative(at))").font(.caption2).foregroundStyle(Color(hex: 0xBDB8AE))
            }
        }
        .padding(18)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.ink, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .overlay(alignment: .center) { if loading && home == nil && hours.isEmpty { ProgressView().tint(.white) } }
    }

    private func heroStat(_ label: String, _ value: String?) -> some View {
        VStack(spacing: 2) {
            Text(value ?? "–").font(.subheadline.weight(.semibold)).monospacedDigit().foregroundStyle(.white)
            Text(label).font(.caption2).foregroundStyle(Color(hex: 0xBDB8AE))
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .combine)
    }

    // MARK: Warnungen

    private var alertsSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            SectionTitle(title: "Unwetterwarnungen")
            ForEach(alerts) { a in
                VStack(alignment: .leading, spacing: 6) {
                    HStack(alignment: .firstTextBaseline) {
                        Label(a.event_de?.capitalized ?? "Warnung", systemImage: "exclamationmark.triangle.fill")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(severityColor(a.severity))
                        Spacer()
                        Text(severityLabel(a.severity)).font(.caption.weight(.semibold)).foregroundStyle(severityColor(a.severity))
                    }
                    Text(validity(a)).font(.caption).foregroundStyle(Theme.secondary)
                    if expandedAlert == a.id, let d = a.description_de {
                        Text(d).font(.footnote)
                        if let i = a.instruction_de { Text(i).font(.footnote).foregroundStyle(Theme.secondary) }
                    } else if let h = a.headline_de {
                        Text(h).font(.footnote)
                    }
                }
                .card()
                .overlay(alignment: .leading) {
                    RoundedRectangle(cornerRadius: 2).fill(severityColor(a.severity)).frame(width: 4).padding(.vertical, 12)
                }
                .onTapGesture { withAnimation { expandedAlert = expandedAlert == a.id ? nil : a.id } }
            }
        }
    }

    private func severityLabel(_ s: String?) -> String {
        switch s { case "extreme": "Extrem"; case "severe": "Unwetter"; case "moderate": "Markant"; default: "Hinweis" }
    }
    private func severityColor(_ s: String?) -> Color {
        switch s {
        case "extreme": Color(hex: 0x8E2A8C)
        case "severe": Color(hex: 0xC62828)
        case "moderate": Theme.accent
        default: Color(hex: 0xA07A00)
        }
    }
    private func validity(_ a: BSAlert) -> String {
        let f: (Date?) -> String = { d in d.map { $0.formatted(.dateTime.weekday(.abbreviated).hour().minute().locale(Locale(identifier: "de_DE"))) } ?? "offen" }
        return "\(f(a.onset)) bis \(f(a.expires))"
    }

    // MARK: Regen in den nächsten 2 Stunden

    private var nowcastSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            SectionTitle(title: "Regen in den nächsten 2 Stunden")
            VStack(alignment: .leading, spacing: 8) {
                Text(nowcastSummary).font(.subheadline.weight(.semibold))
                Chart(nowcast) { p in
                    BarMark(x: .value("Zeit", p.time), y: .value("mm/h", p.mmPerHour), width: .fixed(7))
                        .foregroundStyle(Theme.cool)
                        .clipShape(RoundedRectangle(cornerRadius: 2))
                }
                .chartYAxis {
                    AxisMarks(position: .leading, values: .automatic(desiredCount: 3)) { v in
                        AxisGridLine().foregroundStyle(Theme.line)
                        AxisValueLabel { if let d = v.as(Double.self) { Text(d.formatted(.number.precision(.fractionLength(1)).locale(Locale(identifier: "de_DE")))) } }
                    }
                }
                .chartXAxis {
                    AxisMarks(values: .stride(by: .minute, count: 30)) { _ in
                        AxisValueLabel(format: .dateTime.hour().minute().locale(Locale(identifier: "de_DE")))
                    }
                }
                .frame(height: 90)
                Text("Millimeter pro Stunde, laut DWD-Radar").font(.caption2).foregroundStyle(Theme.secondary)
            }
            .card()
        }
    }

    private var nowcastSummary: String {
        let future = nowcast.filter { $0.time >= .now.addingTimeInterval(-300) }
        let raining = future.first.map { $0.mmPerHour > 0.05 } ?? false
        if raining {
            if let stop = future.first(where: { $0.mmPerHour <= 0.05 }) { return "Regnet gerade, hört etwa um \(Format.time(stop.time)) auf." }
            return "Regnet gerade und hört in den nächsten 2 Stunden nicht auf."
        }
        if let start = future.first(where: { $0.mmPerHour > 0.05 }) { return "Regen ab etwa \(Format.time(start.time))." }
        return "Kein Regen in Sicht."
    }

    // MARK: Stündlich

    private var hourlySection: some View {
        let next = hours.filter { $0.timestamp > .now.addingTimeInterval(-3600) }.prefix(24)
        return VStack(alignment: .leading, spacing: 8) {
            SectionTitle(title: "Die nächsten 24 Stunden")
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 4) {
                    ForEach(Array(next)) { h in
                        VStack(spacing: 6) {
                            Text(h.timestamp <= .now ? "Jetzt" : h.timestamp.formatted(.dateTime.hour(.twoDigits(amPM: .omitted)).locale(Locale(identifier: "de_DE"))))
                                .font(.caption2.weight(h.timestamp <= .now ? .semibold : .regular))
                                .foregroundStyle(h.timestamp <= .now ? Theme.text : Theme.secondary)
                                .lineLimit(1)
                            Image(systemName: WeatherIcon.symbol(h.icon)).symbolRenderingMode(.multicolor).font(.title3)
                                .frame(height: 26)
                                .accessibilityLabel(WeatherIcon.label(h.icon))
                            Text("\(Format.temp(h.temperature))°").font(.subheadline.weight(.semibold)).monospacedDigit()
                            Text(h.precipitation_probability.map { $0 >= 10 ? "\(Int($0)) %" : " " } ?? " ")
                                .font(.caption2).foregroundStyle(Theme.cool)
                        }
                        .frame(width: 54)
                    }
                }
                .padding(.vertical, 12).padding(.horizontal, 8)
            }
            .background(Theme.card, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        }
    }

    // MARK: Temperaturkurve: gemessen + Vorhersage

    private var tempChartSection: some View {
        let measured = (home?.history ?? []).filter { $0.temp != nil }
        let forecast = hours.filter { $0.timestamp >= .now.addingTimeInterval(-3600) && $0.timestamp <= .now.addingTimeInterval(48 * 3600) }
        let start = min(measured.first?.t ?? .now, .now.addingTimeInterval(-6 * 3600))
        let end = Date().addingTimeInterval(48 * 3600)
        let all = measured.compactMap(\.temp) + forecast.compactMap(\.temperature)
        let lo = ((all.min() ?? 0) - 1).rounded(.down)
        let hi = ((all.max() ?? 10) + 1).rounded(.up)
        return VStack(alignment: .leading, spacing: 8) {
            SectionTitle(title: "Außentemperatur")
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 14) {
                    if !measured.isEmpty { legend("Gemessen", Theme.accent, dashed: false) }
                    legend("Vorhersage DWD", Theme.cool, dashed: true)
                    Spacer()
                    if let t = home?.current?.temp ?? nowObs?.temperature {
                        Text("jetzt \(Format.temp(t))°").font(.caption.weight(.semibold)).foregroundStyle(Theme.text)
                    }
                }
                .font(.caption).foregroundStyle(Theme.secondary)
                Chart {
                    ForEach(measured) { p in
                        LineMark(x: .value("Zeit", p.t), y: .value("°C", p.temp ?? 0), series: .value("Reihe", "Gemessen"))
                            .interpolationMethod(.monotone)
                            .foregroundStyle(Theme.accent)
                            .lineStyle(StrokeStyle(lineWidth: 2.5))
                    }
                    // Solange erst wenige Messungen da sind, als Punkte zeigen
                    if measured.count < 4 {
                        ForEach(measured) { p in
                            PointMark(x: .value("Zeit", p.t), y: .value("°C", p.temp ?? 0))
                                .foregroundStyle(Theme.accent).symbolSize(40)
                        }
                    }
                    ForEach(forecast) { h in
                        if let t = h.temperature {
                            LineMark(x: .value("Zeit", h.timestamp), y: .value("°C", t), series: .value("Reihe", "Vorhersage"))
                                .interpolationMethod(.monotone)
                                .foregroundStyle(Theme.cool)
                                .lineStyle(StrokeStyle(lineWidth: 2, dash: [5, 4]))
                        }
                    }
                    RuleMark(x: .value("Jetzt", Date()))
                        .foregroundStyle(Theme.secondary.opacity(0.5))
                        .lineStyle(StrokeStyle(lineWidth: 1, dash: [3, 3]))
                    if lo < 0 && hi > 0 {
                        RuleMark(y: .value("Frost", 0)).foregroundStyle(Theme.cool.opacity(0.35)).lineStyle(StrokeStyle(lineWidth: 1, dash: [2, 3]))
                    }
                }
                .chartYScale(domain: lo...hi)
                .chartXScale(domain: start...end)
                .chartYAxis {
                    AxisMarks(position: .leading, values: .automatic(desiredCount: 4)) { v in
                        AxisGridLine().foregroundStyle(Theme.line)
                        AxisValueLabel { if let d = v.as(Double.self) { Text("\(Int(d))°") } }
                    }
                }
                .chartXAxis {
                    // Tageswechsel beschriften, dazwischen feine Linien alle 6 Stunden
                    AxisMarks(values: .stride(by: .hour, count: 6)) { v in
                        let d = v.as(Date.self) ?? .now
                        let midnight = Calendar.current.component(.hour, from: d) == 0
                        AxisGridLine().foregroundStyle(midnight ? Theme.secondary.opacity(0.35) : Theme.line)
                        if midnight {
                            AxisValueLabel(anchor: .topLeading) {
                                Text(d.formatted(.dateTime.weekday(.abbreviated).locale(Locale(identifier: "de_DE"))))
                            }
                        }
                    }
                }
                .frame(height: 170)
                .accessibilityLabel("Außentemperatur, gemessen und vorhergesagt")
            }
            .card()
        }
    }

    private func legend(_ text: String, _ color: Color, dashed: Bool) -> some View {
        HStack(spacing: 5) {
            Path { p in p.move(to: .init(x: 0, y: 1.5)); p.addLine(to: .init(x: 16, y: 1.5)) }
                .stroke(color, style: StrokeStyle(lineWidth: 3, lineCap: .round, dash: dashed ? [4, 3] : []))
                .frame(width: 16, height: 3)
            Text(text)
        }
    }

    // MARK: 7 Tage

    private var daysSection: some View {
        let days = Array(ForecastDay.from(hours).filter { $0.date >= Calendar.current.startOfDay(for: .now) }.prefix(7))
        let lo = days.map(\.min).min() ?? 0
        let hi = days.map(\.max).max() ?? 10
        return VStack(alignment: .leading, spacing: 8) {
            SectionTitle(title: "7 Tage")
            VStack(spacing: 0) {
                ForEach(Array(days.enumerated()), id: \.element.id) { i, d in
                    HStack(spacing: 10) {
                        Text(Calendar.current.isDateInToday(d.date) ? "Heute" : d.date.formatted(.dateTime.weekday(.abbreviated).locale(Locale(identifier: "de_DE"))))
                            .font(.subheadline.weight(.semibold)).frame(width: 52, alignment: .leading)
                        Image(systemName: WeatherIcon.symbol(d.icon)).symbolRenderingMode(.multicolor).frame(width: 28)
                            .accessibilityLabel(WeatherIcon.label(d.icon))
                        Text(d.precipitationProbability.map { $0 >= 20 ? "\(Int($0)) %" : "" } ?? "")
                            .font(.caption2).foregroundStyle(Theme.cool).frame(width: 34, alignment: .leading)
                        Text("\(Int(d.min.rounded()))°").font(.subheadline).foregroundStyle(Theme.secondary).monospacedDigit().frame(width: 32, alignment: .trailing)
                        RangeBar(lo: lo, hi: hi, from: d.min, to: d.max).frame(height: 6)
                        Text("\(Int(d.max.rounded()))°").font(.subheadline.weight(.semibold)).monospacedDigit().frame(width: 32, alignment: .leading)
                    }
                    .padding(.vertical, 10)
                    .accessibilityElement(children: .combine)
                    if i < days.count - 1 { Divider().overlay(Theme.line) }
                }
            }
            .padding(.horizontal, 14)
            .background(Theme.card, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        }
    }

    // MARK: Karte

    private var radarSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            SectionTitle(title: "Wetterkarte", trailing: layers.contains(.radar) ? radarLabel : nil)
            VStack(spacing: 10) {
                if let loc = location {
                    RadarMap(center: loc, images: mapImages(loc))
                        .frame(height: 320)
                        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                        .overlay(alignment: .topTrailing) {
                            if mapLoading {
                                HStack(spacing: 6) {
                                    ProgressView().controlSize(.mini)
                                    Text("Karte lädt …").font(.caption2)
                                }
                                .padding(.horizontal, 10).padding(.vertical, 6)
                                .background(.regularMaterial, in: Capsule())
                                .padding(8)
                            }
                        }
                        .task(id: layers.contains(.warnings)) { await loadWarnings(loc) }
                        .task(id: loadToken) { await loadRadar(loc) }
                }
                HStack(spacing: 8) {
                    ForEach(DWDLayer.allCases) { l in
                        Button {
                            if layers.contains(l) { layers.remove(l) } else { layers.insert(l) }
                        } label: {
                            Label(l.title, systemImage: l.symbol).font(.footnote.weight(.semibold))
                                .padding(.horizontal, 12).padding(.vertical, 7)
                                .background(layers.contains(l) ? Theme.accentSoft : Theme.background, in: Capsule())
                                .foregroundStyle(layers.contains(l) ? Theme.accent : Theme.secondary)
                        }
                        .buttonStyle(.plain)
                    }
                    Spacer()
                }
                if let mapError {
                    Text(mapError).font(.caption2).foregroundStyle(Theme.accent)
                }
                if layers.contains(.radar), let r = radar, r.times.count > 1 {
                    HStack(spacing: 12) {
                        Button {
                            playing.toggle()
                        } label: {
                            Image(systemName: playing ? "pause.fill" : "play.fill")
                                .font(.callout).frame(width: 34, height: 34)
                                .background(Theme.coolSoft, in: Circle())
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(Theme.cool)
                        .accessibilityLabel(playing ? "Anhalten" : "Abspielen")
                        Slider(value: Binding(get: { Double(frame) }, set: { frame = Int($0.rounded()); playing = false }),
                               in: 0...Double(r.times.count - 1), step: 1)
                            .tint(Theme.cool)
                            .accessibilityLabel("Zeitpunkt des Radarbilds")
                            .accessibilityValue(radarLabel)
                        Button("Jetzt") { playing = false; frame = r.nowIndex }
                            .font(.footnote.weight(.semibold))
                    }
                    .task(id: playing) { await play() }
                }
            }
            .card()
        }
    }

    @State private var loadToken = 0

    private func mapImages(_ loc: CLLocationCoordinate2D) -> [DWDLayer: (UIImage, MKMapRect)] {
        var out: [DWDLayer: (UIImage, MKMapRect)] = [:]
        if layers.contains(.radar), let rr = renderer, let img = rr.image(frame) { out[.radar] = (img, rr.area.mapRect) }
        if layers.contains(.warnings), let w = warnImage { out[.warnings] = (w, RadarArea(center: loc).mapRect) }
        return out
    }

    /// Alle Radar-Zeitschritte auf einmal von Bright Sky (DWD-Daten), Bilder rechnet die App selbst.
    private func loadRadar(_ loc: CLLocationCoordinate2D) async {
        mapLoading = true
        defer { mapLoading = false }
        do {
            let r = try await RadarFrames.load(lat: loc.latitude, lon: loc.longitude)
            let rr = await Task.detached(priority: .userInitiated) {
                let rr = RadarRenderer(radar: r, area: RadarArea(center: loc, halfMeters: 300_000))
                _ = rr.image(r.nowIndex)
                return rr
            }.value
            radar = r
            renderer = rr
            frame = r.nowIndex
            mapError = nil
            // übrige Bilder im Hintergrund vorbereiten, damit das Abspielen flüssig ist
            Task.detached(priority: .utility) { for i in r.times.indices { _ = rr.image(i) } }
        } catch {
            mapError = "Regenradar: \(error.localizedDescription)"
        }
    }

    /// Warnkarte (DWD-Kartendienst, ein Bild, kann etwas dauern).
    private func loadWarnings(_ loc: CLLocationCoordinate2D) async {
        guard layers.contains(.warnings) else { return }
        mapLoading = true
        defer { mapLoading = false }
        do {
            warnImage = try await DWDImages.shared.image(.warnings, area: RadarArea(center: loc), time: .now)
        } catch {
            mapError = "Warnungen: Der DWD-Kartendienst antwortet gerade sehr langsam."
        }
    }

    private func play() async {
        guard playing, let r = radar else { return }
        while !Task.isCancelled && playing {
            frame = frame + 1 >= r.times.count ? 0 : frame + 1
            try? await Task.sleep(for: .milliseconds(frame == r.nowIndex ? 900 : 350))
        }
    }

    private var radarLabel: String {
        guard let r = radar, r.times.indices.contains(frame) else { return "" }
        let t = r.times[frame]
        return t > .now ? "Vorhersage \(Format.time(t))" : "Radar \(Format.time(t))"
    }

    // MARK: Bezug zur Heizung

    private struct DayRow: Identifiable {
        var date: Date
        var lo: Double?
        var hi: Double?
        var heat: Double?
        var id: Date { date }
    }

    /// Letzte 14 Tage: Außentemperatur von der HCU, sonst vom DWD; Heizstunden vom Server.
    private var dayRows: [DayRow] {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(identifier: "Europe/Berlin") ?? .current
        let dwd = Dictionary(uniqueKeysWithValues: ForecastDay.from(past + hours).map { (cal.startOfDay(for: $0.date), $0) })
        let server = Dictionary((daily?.days ?? []).compactMap { d in d.day.map { (cal.startOfDay(for: $0), d) } }, uniquingKeysWith: { a, _ in a })
        let today = cal.startOfDay(for: .now)
        return (0..<14).reversed().compactMap { i -> DayRow? in
            guard let day = cal.date(byAdding: .day, value: -i, to: today) else { return nil }
            let s = server[day]
            let lo = s?.outdoor?.min ?? dwd[day]?.min
            let hi = s?.outdoor?.max ?? dwd[day]?.max
            let heat = s.map(\.heatHours)
            if lo == nil && heat == nil { return nil }
            return DayRow(date: day, lo: lo, hi: hi, heat: heat)
        }
    }

    private func heatingSection(_ days: [DayRow]) -> some View {
        let heatDays = days.filter { ($0.heat ?? 0) > 0 }
        let temps = days.flatMap { [$0.lo, $0.hi].compactMap { $0 } }
        let tLo = ((temps.min() ?? 0) - 2).rounded(.down)
        let tHi = ((temps.max() ?? 10) + 2).rounded(.up)
        return VStack(alignment: .leading, spacing: 8) {
            SectionTitle(title: "Wetter und Heizung", trailing: "14 Tage")
            VStack(alignment: .leading, spacing: 10) {
                Text("Außentemperatur pro Tag (Tief bis Hoch)").font(.caption.weight(.semibold)).foregroundStyle(Theme.secondary)
                Chart(days) { day in
                    if let lo = day.lo, let hi = day.hi {
                        BarMark(x: .value("Tag", day.date, unit: .day), yStart: .value("min", lo), yEnd: .value("max", max(hi, lo + 0.3)), width: .ratio(0.55))
                            .foregroundStyle(Theme.cool)
                            .clipShape(RoundedRectangle(cornerRadius: 3))
                    }
                }
                .chartYScale(domain: tLo...tHi)
                .chartYAxis {
                    AxisMarks(position: .leading, values: .automatic(desiredCount: 3)) { v in
                        AxisGridLine().foregroundStyle(Theme.line)
                        AxisValueLabel { if let x = v.as(Double.self) { Text("\(Int(x))°") } }
                    }
                }
                .chartXScale(domain: (days.first?.date ?? .now)...(Calendar.current.date(byAdding: .day, value: 1, to: days.last?.date ?? .now) ?? .now))
                .chartXAxis { dayAxis }
                .frame(height: 110)

                if heatDays.count >= 2 {
                    Text("Heizstunden aller Räume pro Tag").font(.caption.weight(.semibold)).foregroundStyle(Theme.secondary)
                    Chart(days) { day in
                        if let h = day.heat {
                            BarMark(x: .value("Tag", day.date, unit: .day), y: .value("Stunden", h), width: .ratio(0.55))
                                .foregroundStyle(Theme.accent)
                                .clipShape(RoundedRectangle(cornerRadius: 3))
                        }
                    }
                    .chartXScale(domain: (days.first?.date ?? .now)...(Calendar.current.date(byAdding: .day, value: 1, to: days.last?.date ?? .now) ?? .now))
                    .chartYAxis {
                        AxisMarks(position: .leading, values: .automatic(desiredCount: 3)) { v in
                            AxisGridLine().foregroundStyle(Theme.line)
                            AxisValueLabel { if let x = v.as(Double.self) { Text("\(Int(x)) h") } }
                        }
                    }
                    .chartXAxis { dayAxis }
                    .frame(height: 110)
                } else {
                    Label("Die Heizstunden erscheinen hier, sobald ein paar Tage aufgezeichnet sind.", systemImage: "clock")
                        .font(.footnote).foregroundStyle(Theme.secondary)
                }
            }
            .card()
        }
    }

    private var dayAxis: some AxisContent {
        AxisMarks(values: .stride(by: .day, count: 2)) { _ in
            AxisValueLabel(format: .dateTime.day().month(.defaultDigits).locale(Locale(identifier: "de_DE")))
        }
    }

    // MARK: Laden

    private func load() async {
        loading = true
        defer { loading = false }
        problem = nil
        let service = model.service
        async let h = try? service.weather()
        async let d = try? service.daily(days: 30)
        home = await h
        daily = await d
        guard let loc = location else {
            problem = "Für die Vorhersage fehlt der Ort der Wohnung. Lege ihn unter Anwesenheit fest."
            return
        }
        async let f = try? BrightSky.shared.forecast(lat: loc.latitude, lon: loc.longitude)
        async let c = try? BrightSky.shared.current(lat: loc.latitude, lon: loc.longitude)
        async let a = try? BrightSky.shared.alerts(lat: loc.latitude, lon: loc.longitude)
        async let n = try? BrightSky.shared.nowcast(lat: loc.latitude, lon: loc.longitude)
        async let p = try? BrightSky.shared.past(lat: loc.latitude, lon: loc.longitude, days: 14)
        let fc = await f
        hours = fc ?? hours
        nowObs = await c
        if let r = await a {
            alerts = r.alerts.sorted { ($0.onset ?? .distantPast) < ($1.onset ?? .distantPast) }
            place = r.location?.name_short ?? r.location?.name
        }
        nowcast = await n ?? []
        past = await p ?? past
        if fc == nil { problem = "Der DWD ist gerade nicht erreichbar. Zieh nach unten, um es erneut zu versuchen." }
    }
}

/// Balken von Tiefst- bis Höchstwert, innerhalb der Spanne aller Tage.
private struct RangeBar: View {
    var lo: Double, hi: Double, from: Double, to: Double
    var body: some View {
        GeometryReader { g in
            let span = max(hi - lo, 1)
            let x0 = (from - lo) / span * g.size.width
            let x1 = (to - lo) / span * g.size.width
            ZStack(alignment: .leading) {
                Capsule().fill(Theme.line)
                Capsule()
                    .fill(LinearGradient(colors: [Theme.cool, Theme.accent], startPoint: .leading, endPoint: .trailing))
                    .frame(width: max(6, x1 - x0))
                    .offset(x: x0)
            }
        }
        .accessibilityHidden(true)
    }
}
