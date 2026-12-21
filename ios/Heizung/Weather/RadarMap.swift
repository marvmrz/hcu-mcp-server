import MapKit
import SwiftUI

/// Kartenebenen vom DWD-Geodienst (WMS).
enum DWDLayer: String, CaseIterable, Identifiable {
    case radar = "dwd:Niederschlagsradar"
    case warnings = "dwd:Warnungen_Gemeinden"
    var id: String { rawValue }
    var title: String { self == .radar ? "Regenradar" : "Warnungen" }
    var symbol: String { self == .radar ? "cloud.rain" : "exclamationmark.triangle" }
}

/// Ausschnitt um die Wohnung in Web-Mercator (EPSG:3857).
struct RadarArea: Equatable {
    var minX: Double, minY: Double, maxX: Double, maxY: Double

    /// Quadrat mit `halfMeters` Mercator-Metern um den Mittelpunkt (≈ 0,65 × echte Meter in Hessen).
    init(center: CLLocationCoordinate2D, halfMeters: Double = 400_000) {
        let r = 20037508.342789244
        let x = center.longitude * r / 180
        let y = log(tan((90 + center.latitude) * .pi / 360)) * r / .pi
        minX = x - halfMeters; maxX = x + halfMeters
        minY = y - halfMeters; maxY = y + halfMeters
    }

    var bbox: String { "\(minX),\(minY),\(maxX),\(maxY)" }

    private static func coordinate(x: Double, y: Double) -> CLLocationCoordinate2D {
        let r = 20037508.342789244
        let lon = x / r * 180
        let lat = atan(exp(y / r * .pi)) * 360 / .pi - 90
        return .init(latitude: lat, longitude: lon)
    }

    var mapRect: MKMapRect {
        let tl = MKMapPoint(Self.coordinate(x: minX, y: maxY))
        let br = MKMapPoint(Self.coordinate(x: maxX, y: minY))
        return MKMapRect(x: tl.x, y: tl.y, width: br.x - tl.x, height: br.y - tl.y)
    }
}

/// Lädt ein einziges Bild pro Ebene und Zeitpunkt. Der DWD rechnet jedes Bild live (teils 5–30 s),
/// deshalb wenige große Bilder statt vieler Kacheln, mit langem Timeout und Zwischenspeicher.
actor DWDImages {
    static let shared = DWDImages()
    private var cache: [String: UIImage] = [:]
    private var order: [String] = []

    func image(_ layer: DWDLayer, area: RadarArea, time: Date) async throws -> UIImage {
        let key = "\(layer.rawValue)|\(area.bbox)|\(layer == .radar ? Int(time.timeIntervalSince1970) : Int(time.timeIntervalSince1970 / 900))"
        if let hit = cache[key] { return hit }
        var c = URLComponents(string: "https://maps.dwd.de/geoserver/dwd/wms")!
        c.queryItems = [
            .init(name: "service", value: "WMS"), .init(name: "version", value: "1.3.0"),
            .init(name: "request", value: "GetMap"), .init(name: "layers", value: layer.rawValue),
            .init(name: "styles", value: ""), .init(name: "format", value: "image/png"),
            .init(name: "transparent", value: "true"), .init(name: "crs", value: "EPSG:3857"),
            .init(name: "width", value: "1024"), .init(name: "height", value: "1024"),
            .init(name: "bbox", value: area.bbox),
        ]
        if layer == .radar {
            c.queryItems?.append(.init(name: "time", value: ISO8601DateFormatter().string(from: time)))
        }
        var req = URLRequest(url: c.url!)
        req.timeoutInterval = 90
        let (data, response) = try await URLSession.shared.data(for: req)
        let http = response as? HTTPURLResponse
        guard http?.statusCode == 200, (http?.value(forHTTPHeaderField: "Content-Type") ?? "").hasPrefix("image"),
              let img = UIImage(data: data) else {
            throw ServiceError(message: "Der DWD-Kartendienst hat kein Bild geliefert.")
        }
        cache[key] = img
        order.append(key)
        if order.count > 40 { cache[order.removeFirst()] = nil }
        return img
    }
}

final class ImageOverlay: NSObject, MKOverlay {
    let image: UIImage
    let layer: DWDLayer
    let boundingMapRect: MKMapRect
    var coordinate: CLLocationCoordinate2D { MKMapPoint(x: boundingMapRect.midX, y: boundingMapRect.midY).coordinate }

    init(image: UIImage, layer: DWDLayer, rect: MKMapRect) {
        self.image = image
        self.layer = layer
        self.boundingMapRect = rect
    }
}

final class ImageOverlayRenderer: MKOverlayRenderer {
    override func draw(_ mapRect: MKMapRect, zoomScale: MKZoomScale, in context: CGContext) {
        guard let o = overlay as? ImageOverlay else { return }
        let rect = self.rect(for: o.boundingMapRect)
        context.interpolationQuality = .none   // 1-km-Felder scharf lassen, nicht verschmieren
        UIGraphicsPushContext(context)
        o.image.draw(in: rect)
        UIGraphicsPopContext()
    }
}

struct RadarMap: UIViewRepresentable {
    var center: CLLocationCoordinate2D
    var area: RadarArea
    var images: [DWDLayer: UIImage]

    func makeUIView(context: Context) -> MKMapView {
        let map = MKMapView()
        map.delegate = context.coordinator
        // Gedämpfte Karte, damit Regenflächen gut zu sehen sind.
        let config = MKStandardMapConfiguration(elevationStyle: .flat, emphasisStyle: .muted)
        config.pointOfInterestFilter = .excludingAll
        map.preferredConfiguration = config
        map.showsCompass = false
        map.setRegion(MKCoordinateRegion(center: center, latitudinalMeters: 300_000, longitudinalMeters: 300_000), animated: false)
        let pin = MKPointAnnotation()
        pin.coordinate = center
        pin.title = "Zuhause"
        map.addAnnotation(pin)
        return map
    }

    func updateUIView(_ map: MKMapView, context: Context) {
        let current = map.overlays.compactMap { $0 as? ImageOverlay }
        let same = current.count == images.count && current.allSatisfy { images[$0.layer] === $0.image }
        if same { return }
        map.removeOverlays(current)
        for layer in DWDLayer.allCases.reversed() {   // Warnungen unten, Radar oben
            if let img = images[layer] {
                map.addOverlay(ImageOverlay(image: img, layer: layer, rect: area.mapRect), level: .aboveRoads)
            }
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    final class Coordinator: NSObject, MKMapViewDelegate {
        func mapView(_ mapView: MKMapView, rendererFor overlay: MKOverlay) -> MKOverlayRenderer {
            let r = ImageOverlayRenderer(overlay: overlay)
            r.alpha = (overlay as? ImageOverlay)?.layer == .warnings ? 0.55 : 0.9
            return r
        }
    }
}

enum RadarClock {
    /// Letzter sicher vorhandener 5-Minuten-Zeitpunkt (Messung kommt ca. 5–10 Minuten verzögert).
    static func latest(_ now: Date = .now) -> Date {
        let t = now.addingTimeInterval(-10 * 60).timeIntervalSince1970
        return Date(timeIntervalSince1970: (t / 300).rounded(.down) * 300)
    }
}
