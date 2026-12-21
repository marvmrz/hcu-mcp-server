import CoreLocation
import MapKit
import UIKit

/// DWD-Radar (RADOLAN, 1 km, alle 5 Minuten, 2 h Vorhersage) als Rohdaten von Bright Sky.
/// Ein Abruf liefert alle Zeitschritte. Die App rechnet daraus selbst weiche Bilder,
/// passend auf die Apple-Karte (Web-Mercator). Das geht in Sekundenbruchteilen.
struct RadarFrames: Sendable {
    var times: [Date]
    var frames: [[UInt16]]   // je Zeitpunkt rows × cols, Zeile für Zeile von oben
    var rows: Int
    var cols: Int
    var posX: Double         // Lage der Wohnung im Ausschnitt (Spalte, Zeile)
    var posY: Double
    var home: CLLocationCoordinate2D

    static func load(lat: Double, lon: Double, distance: Int = 200_000) async throws -> RadarFrames {
        struct Frame: Decodable { var timestamp: Date; var precipitation_5: String }
        struct Pos: Decodable { var x: Double; var y: Double }
        struct R: Decodable { var radar: [Frame]; var bbox: [Int]?; var latlon_position: Pos? }
        var c = URLComponents(string: "https://api.brightsky.dev/radar")!
        c.queryItems = [
            .init(name: "lat", value: String(format: "%.2f", lat)), .init(name: "lon", value: String(format: "%.2f", lon)),
            .init(name: "distance", value: "\(distance)"), .init(name: "format", value: "bytes"),
            .init(name: "tz", value: "Europe/Berlin"),
        ]
        var req = URLRequest(url: c.url!)
        req.timeoutInterval = 30
        let (data, response) = try await URLSession.shared.data(for: req)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else {
            throw ServiceError(message: "Das Regenradar ist gerade nicht erreichbar.")
        }
        let d = JSONDecoder()
        d.dateDecodingStrategy = .iso8601
        let r = try d.decode(R.self, from: data)
        guard let bbox = r.bbox, bbox.count == 4, let pos = r.latlon_position else {
            throw ServiceError(message: "Das Regenradar hat keinen Ausschnitt geliefert.")
        }
        let rows = bbox[2] - bbox[0] + 1
        let cols = bbox[3] - bbox[1] + 1
        var times: [Date] = []
        var frames: [[UInt16]] = []
        for f in r.radar {
            guard let raw = Data(base64Encoded: f.precipitation_5), raw.count >= rows * cols * 2 else { continue }
            var values = [UInt16](repeating: 0, count: rows * cols)
            raw.withUnsafeBytes { buf in
                for i in 0..<(rows * cols) {
                    values[i] = UInt16(littleEndian: buf.loadUnaligned(fromByteOffset: i * 2, as: UInt16.self))
                }
            }
            times.append(f.timestamp)
            frames.append(values)
        }
        return RadarFrames(times: times, frames: frames, rows: rows, cols: cols, posX: pos.x, posY: pos.y,
                           home: .init(latitude: lat, longitude: lon))
    }

    /// Index des Bildes, das "jetzt" am nächsten liegt (letzte Messung).
    var nowIndex: Int {
        let now = Date()
        return times.lastIndex { $0 <= now.addingTimeInterval(-5 * 60) } ?? 0
    }
}

/// Rechnet Radarbilder für einen Mercator-Ausschnitt. Die Zuordnung Bildpunkt → Radarzelle
/// wird einmal berechnet und dann für alle Zeitschritte benutzt.
final class RadarRenderer: @unchecked Sendable {
    let area: RadarArea
    let size: Int
    private let radar: RadarFrames
    private var map: [Float]   // je Bildpunkt gx, gy (−1 = außerhalb)
    private var cache: [Int: UIImage] = [:]
    private let lock = NSLock()

    init(radar: RadarFrames, area: RadarArea, size: Int = 640) {
        self.radar = radar
        self.area = area
        self.size = size
        map = [Float](repeating: -1, count: size * size * 2)
        // Polarstereographische Projektion des DWD-Gitters (Kugel R=6378137, wahr bei 60° N, Mittelmeridian 10° E)
        let R = 6378137.0, k = 1 + sin(60 * Double.pi / 180)
        func stereo(_ lat: Double, _ lon: Double) -> (Double, Double) {
            let rho = R * k * tan((90 - lat) * .pi / 360)
            let l = (lon - 10) * .pi / 180
            return (rho * sin(l), -rho * cos(l))
        }
        let (hx, hy) = stereo(radar.home.latitude, radar.home.longitude)
        let r = 20037508.342789244
        let step = (area.maxX - area.minX) / Double(size)
        for j in 0..<size {
            let my = area.maxY - (Double(j) + 0.5) * step
            let lat = atan(exp(my / r * .pi)) * 360 / .pi - 90
            for i in 0..<size {
                let mx = area.minX + (Double(i) + 0.5) * step
                let lon = mx / r * 180
                let (x, y) = stereo(lat, lon)
                let gx = (x - hx) / 1000 + radar.posX
                let gy = -(y - hy) / 1000 + radar.posY
                let idx = (j * size + i) * 2
                if gx >= 0, gy >= 0, gx <= Double(radar.cols - 1), gy <= Double(radar.rows - 1) {
                    map[idx] = Float(gx)
                    map[idx + 1] = Float(gy)
                }
            }
        }
    }

    func image(_ frame: Int) -> UIImage? {
        lock.lock(); defer { lock.unlock() }
        if let hit = cache[frame] { return hit }
        guard radar.frames.indices.contains(frame) else { return nil }
        let values = radar.frames[frame]
        let cols = radar.cols
        var pixels = [UInt8](repeating: 0, count: size * size * 4)
        for p in 0..<(size * size) {
            let gx = map[p * 2], gy = map[p * 2 + 1]
            if gx < 0 { continue }
            // weich: bilinear zwischen den vier Nachbarzellen
            let x0 = Int(gx), y0 = Int(gy)
            let x1 = min(x0 + 1, cols - 1), y1 = min(y0 + 1, radar.rows - 1)
            let fx = gx - Float(x0), fy = gy - Float(y0)
            let v00 = Float(values[y0 * cols + x0]), v10 = Float(values[y0 * cols + x1])
            let v01 = Float(values[y1 * cols + x0]), v11 = Float(values[y1 * cols + x1])
            let v = (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy
            let mmh = v * 0.12   // 0,01 mm je 5 min → mm/h
            guard let c = Self.color(mmh) else { continue }
            // vormultipliziertes Alpha
            pixels[p * 4] = UInt8(Float(c.0) * c.3)
            pixels[p * 4 + 1] = UInt8(Float(c.1) * c.3)
            pixels[p * 4 + 2] = UInt8(Float(c.2) * c.3)
            pixels[p * 4 + 3] = UInt8(255 * c.3)
        }
        let cs = CGColorSpaceCreateDeviceRGB()
        guard let provider = CGDataProvider(data: Data(pixels) as CFData),
              let cg = CGImage(width: size, height: size, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: size * 4,
                               space: cs, bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue),
                               provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent)
        else { return nil }
        let img = UIImage(cgImage: cg)
        cache[frame] = img
        return img
    }

    /// Farbskala in mm/h: hellblau (Niesel) → blau → gelb → orange → rot → magenta.
    static func color(_ mmh: Float) -> (UInt8, UInt8, UInt8, Float)? {
        switch mmh {
        case ..<0.1: nil
        case ..<0.5: (120, 190, 255, 0.55)
        case ..<1: (60, 140, 240, 0.7)
        case ..<2: (30, 90, 215, 0.8)
        case ..<5: (250, 215, 40, 0.85)
        case ..<10: (250, 140, 30, 0.9)
        case ..<20: (230, 50, 40, 0.9)
        default: (200, 40, 170, 0.9)
        }
    }
}
