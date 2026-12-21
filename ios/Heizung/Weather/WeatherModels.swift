import Foundation

// MARK: Vom eigenen Server (HCU)

/// Wetter, wie es die HCU kennt, plus Ort der Wohnung und Verlauf der Außentemperatur.
struct HomeWeather: Codable, Equatable {
    var location: Location?
    var current: Current?
    var history: [Point]?

    struct Location: Codable, Equatable { var lat: Double; var lon: Double; var name: String? }
    struct Current: Codable, Equatable {
        var temp: Double?
        var humidity: Double?
        var wind: Double?
        var windDir: Double?
        var condition: String?
        var daytime: String?
        var minToday: Double?
        var maxToday: Double?
        var at: Date?
    }
    struct Point: Codable, Equatable, Identifiable { var t: Date; var temp: Double?; var id: Date { t } }
}

/// Tageswerte pro Raum (und "Außen") vom Server.
struct DailyOverview: Codable, Equatable {
    var days: [Day]
    struct Day: Codable, Equatable, Identifiable {
        var date: String
        var rooms: [String: Stat]
        var id: String { date }
        var day: Date? {
            let f = DateFormatter()
            f.dateFormat = "yyyy-MM-dd"
            f.timeZone = TimeZone(identifier: "Europe/Berlin")
            return f.date(from: date)
        }
        var outdoor: Stat? { rooms["Außen"] }
        /// Summe der Heizstunden aller Räume.
        var heatHours: Double { rooms.filter { $0.key != "Außen" }.compactMap(\.value.heatHours).reduce(0, +) }
    }
    struct Stat: Codable, Equatable { var min: Double?; var max: Double?; var avg: Double?; var heatHours: Double? }
}

// MARK: DWD über Bright Sky (api.brightsky.dev)

struct BSWeather: Codable, Equatable, Identifiable {
    var timestamp: Date
    var temperature: Double?
    var precipitation: Double?
    var precipitation_probability: Double?
    var wind_speed: Double?
    var wind_gust_speed: Double?
    var wind_direction: Double?
    var relative_humidity: Double?
    var cloud_cover: Double?
    var sunshine: Double?
    var condition: String?
    var icon: String?
    var id: Date { timestamp }
}

struct BSAlert: Codable, Equatable, Identifiable {
    var alert_id: String?
    var id: String { alert_id ?? "\(headline_de ?? "")-\(onset?.timeIntervalSince1970 ?? 0)" }
    var severity: String?
    var onset: Date?
    var expires: Date?
    var event_de: String?
    var headline_de: String?
    var description_de: String?
    var instruction_de: String?
}

struct BSAlertLocation: Codable, Equatable { var name: String?; var name_short: String?; var district: String? }

/// Ein Tag der 7-Tage-Vorhersage, aus den Stundenwerten zusammengefasst.
struct ForecastDay: Identifiable, Equatable {
    var date: Date
    var min: Double
    var max: Double
    var icon: String?
    var precipitation: Double
    var precipitationProbability: Double?
    var id: Date { date }

    static func from(_ hours: [BSWeather]) -> [ForecastDay] {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(identifier: "Europe/Berlin") ?? .current
        let groups = Dictionary(grouping: hours) { cal.startOfDay(for: $0.timestamp) }
        return groups.keys.sorted().compactMap { day in
            let hs = groups[day] ?? []
            let temps = hs.compactMap(\.temperature)
            guard hs.count >= 12, let lo = temps.min(), let hi = temps.max() else { return nil }
            // Symbol des Tages: das "schlechteste" Wetter zwischen 8 und 20 Uhr
            let daytime = hs.filter { (8...20).contains(cal.component(.hour, from: $0.timestamp)) }
            let icon = daytime.compactMap(\.icon).max { WeatherIcon.rank($0) < WeatherIcon.rank($1) }
            return ForecastDay(date: day, min: lo, max: hi, icon: icon,
                               precipitation: hs.compactMap(\.precipitation).reduce(0, +),
                               precipitationProbability: hs.compactMap(\.precipitation_probability).max())
        }
    }
}

/// Regen in den nächsten zwei Stunden am Ort (Radar-Vorhersage).
struct NowcastPoint: Identifiable, Equatable {
    var time: Date
    var mmPerHour: Double
    var id: Date { time }
}

enum WeatherIcon {
    static func symbol(_ icon: String?) -> String {
        switch icon {
        case "clear-day": "sun.max.fill"
        case "clear-night": "moon.stars.fill"
        case "partly-cloudy-day": "cloud.sun.fill"
        case "partly-cloudy-night": "cloud.moon.fill"
        case "cloudy": "cloud.fill"
        case "fog": "cloud.fog.fill"
        case "wind": "wind"
        case "rain": "cloud.rain.fill"
        case "sleet": "cloud.sleet.fill"
        case "snow": "cloud.snow.fill"
        case "hail": "cloud.hail.fill"
        case "thunderstorm": "cloud.bolt.rain.fill"
        default: "cloud.fill"
        }
    }

    static func label(_ icon: String?) -> String {
        switch icon {
        case "clear-day", "clear-night": "Klar"
        case "partly-cloudy-day", "partly-cloudy-night": "Teils bewölkt"
        case "cloudy": "Bewölkt"
        case "fog": "Nebel"
        case "wind": "Windig"
        case "rain": "Regen"
        case "sleet": "Schneeregen"
        case "snow": "Schnee"
        case "hail": "Hagel"
        case "thunderstorm": "Gewitter"
        default: "–"
        }
    }

    static func rank(_ icon: String) -> Int {
        ["clear-day": 0, "clear-night": 0, "partly-cloudy-day": 1, "partly-cloudy-night": 1, "cloudy": 2, "fog": 3,
         "wind": 4, "rain": 5, "sleet": 6, "snow": 7, "hail": 8, "thunderstorm": 9][icon] ?? 2
    }

    /// HCU-Wetterzustand (weatherCondition) grob auf Bright-Sky-Symbole abbilden.
    static func fromHCU(_ c: String?, night: Bool) -> String? {
        guard let c else { return nil }
        switch c {
        case "CLEAR": return night ? "clear-night" : "clear-day"
        case "LIGHT_CLOUDY": return night ? "partly-cloudy-night" : "partly-cloudy-day"
        case "CLOUDY": return "cloudy"
        case "FOGGY": return "fog"
        case "STRONG_WIND": return "wind"
        case "CLOUDY_WITH_RAIN", "HEAVY_RAIN": return "rain"
        case "CLOUDY_WITH_SNOW_RAIN", "HEAVY_SNOW_RAIN": return "sleet"
        case "CLOUDY_WITH_SNOW", "HEAVY_SNOW": return "snow"
        case "THUNDERSTORM": return "thunderstorm"
        default: return nil
        }
    }
}
