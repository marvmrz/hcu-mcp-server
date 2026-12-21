import MapKit
import Observation
import SwiftUI

/// Kartenebenen vom DWD-Geodienst (WMS), als Kacheln über Apple-Karten gelegt.
enum DWDLayer: String, CaseIterable, Identifiable {
    case radar = "dwd:Niederschlagsradar"
    case warnings = "dwd:Warnungen_Gemeinden"
    var id: String { rawValue }
    var title: String { self == .radar ? "Regenradar" : "Warnungen" }
    var symbol: String { self == .radar ? "cloud.rain" : "exclamationmark.triangle" }
}

/// WMS-Kacheln in Web-Mercator (EPSG:3857).
final class DWDTileOverlay: MKTileOverlay {
    let layer: DWDLayer
    let time: Date

    init(layer: DWDLayer, time: Date) {
        self.layer = layer
        self.time = time
        super.init(urlTemplate: nil)
        canReplaceMapContent = false
        tileSize = CGSize(width: 256, height: 256)
        minimumZ = 1
        maximumZ = 19   // WMS rendert jede Zoomstufe selbst, also nicht begrenzen
    }

    /// Kacheln selbst laden, damit Fehler sichtbar werden (Status unter der Karte).
    override func loadTile(at path: MKTileOverlayPath, result: @escaping (Data?, Error?) -> Void) {
        var req = URLRequest(url: url(forTilePath: path))
        req.setValue("Heizung-App (iOS)", forHTTPHeaderField: "User-Agent")
        req.timeoutInterval = 20
        let tileURL = req.url?.absoluteString ?? ""
        URLSession.shared.dataTask(with: req) { data, response, error in
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            let type = (response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Type") ?? ""
            let ok = error == nil && code == 200 && type.hasPrefix("image")
            if !ok {
                let detail = error?.localizedDescription ?? "HTTP \(code) \(type)"
                print("DWD-Kachel fehlgeschlagen: \(detail) \(tileURL)")
                Task { @MainActor in RadarStatus.shared.fail(detail) }
                result(nil, error ?? URLError(.badServerResponse))
            } else {
                Task { @MainActor in RadarStatus.shared.loaded += 1 }
                result(data, nil)
            }
        }.resume()
    }

    override func url(forTilePath path: MKTileOverlayPath) -> URL {
        let world = 20037508.342789244
        let size = 2 * world / pow(2, Double(path.z))
        let minX = -world + Double(path.x) * size
        let maxY = world - Double(path.y) * size
        var c = URLComponents(string: "https://maps.dwd.de/geoserver/dwd/wms")!
        c.queryItems = [
            .init(name: "service", value: "WMS"), .init(name: "version", value: "1.3.0"),
            .init(name: "request", value: "GetMap"), .init(name: "layers", value: layer.rawValue),
            .init(name: "styles", value: ""), .init(name: "format", value: "image/png"),
            .init(name: "transparent", value: "true"), .init(name: "crs", value: "EPSG:3857"),
            .init(name: "width", value: "256"), .init(name: "height", value: "256"),
            .init(name: "bbox", value: "\(minX),\(maxY - size),\(minX + size),\(maxY)"),
        ]
        // Nur das Radar hat eine Zeitachse (alle 5 Minuten, inkl. 2 Stunden Vorhersage).
        if layer == .radar {
            let f = ISO8601DateFormatter()
            c.queryItems?.append(.init(name: "time", value: f.string(from: time)))
        } else {
            c.queryItems?.append(.init(name: "_", value: "\(Int(time.timeIntervalSince1970 / 300))"))
        }
        return c.url!
    }
}

struct RadarMap: UIViewRepresentable {
    var center: CLLocationCoordinate2D
    var layers: Set<DWDLayer>
    var time: Date

    func makeUIView(context: Context) -> MKMapView {
        let map = MKMapView()
        map.delegate = context.coordinator
        // Gedämpfte, graue Karte: Wälder und Parks sind sonst grün und sehen aus wie leichter Regen.
        let config = MKStandardMapConfiguration(elevationStyle: .flat, emphasisStyle: .muted)
        config.pointOfInterestFilter = .excludingAll
        config.showsTraffic = false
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
        let wanted = DWDLayer.allCases.filter { layers.contains($0) }
        let current = map.overlays.compactMap { $0 as? DWDTileOverlay }
        if current.map(\.layer) == wanted && current.allSatisfy({ $0.time == time }) { return }
        map.removeOverlays(current)
        for layer in wanted {
            map.addOverlay(DWDTileOverlay(layer: layer, time: time), level: .aboveRoads)
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    final class Coordinator: NSObject, MKMapViewDelegate {
        func mapView(_ mapView: MKMapView, rendererFor overlay: MKOverlay) -> MKOverlayRenderer {
            if let tiles = overlay as? DWDTileOverlay {
                let r = MKTileOverlayRenderer(tileOverlay: tiles)
                r.alpha = tiles.layer == .radar ? 0.9 : 0.55
                return r
            }
            return MKOverlayRenderer(overlay: overlay)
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

@MainActor
@Observable
final class RadarStatus {
    static let shared = RadarStatus()
    var loaded = 0
    var failed = 0
    var lastError: String?
    func fail(_ e: String) { failed += 1; lastError = e }
    func reset() { loaded = 0; failed = 0; lastError = nil }
}
