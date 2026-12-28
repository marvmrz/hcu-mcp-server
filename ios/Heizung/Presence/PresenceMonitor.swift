import CoreLocation
import Foundation
import Observation
import UIKit

/// Geofencing: zwei Kreise um die Wohnung.
/// - klein (150 m): drin = zu Hause, raus = unterwegs
/// - groß (Vorheiz-Entfernung, z. B. 20 km): rein = auf dem Heimweg
/// Gemeldet wird nur der Zustand, nie der Standort.
@MainActor
@Observable
final class PresenceMonitor: NSObject, CLLocationManagerDelegate {
    private let manager = CLLocationManager()
    private let defaults = UserDefaults.standard

    var authorization: CLAuthorizationStatus
    var homeLocation: CLLocationCoordinate2D?
    var lastState: PresenceState?
    /// Meldet den Zustand an den Server. Gibt true zurück, wenn es angekommen ist.
    var onChange: (@MainActor (PresenceState) async -> Bool)?

    private static let homeRadius: CLLocationDistance = 150
    private var pendingSaveHome = false

    override init() {
        authorization = manager.authorizationStatus
        if defaults.object(forKey: "home.lat") != nil {
            homeLocation = CLLocationCoordinate2D(latitude: defaults.double(forKey: "home.lat"), longitude: defaults.double(forKey: "home.lon"))
        }
        if let raw = defaults.string(forKey: "presence.last") { lastState = PresenceState(rawValue: raw) }
        super.init()
        manager.delegate = self
        // Kreise und Ersatz-Überwachung nach jedem Start sicherstellen (auch bei Start im Hintergrund).
        if isActive {
            manager.startMonitoringSignificantLocationChanges()
            for region in manager.monitoredRegions where region.identifier == "home" { manager.requestState(for: region) }
        }
    }

    /// Beim Öffnen der App: aktuellen Ort prüfen und unzugestellte Meldung nachholen.
    func sync() {
        guard isActive else { return }
        manager.requestLocation()
        // Drinnen ist der GPS-Wert oft zu ungenau für "zu Hause". Der Kreis-Zustand
        // nutzt auch WLAN und Funkzellen und ist dort verlässlicher.
        for region in manager.monitoredRegions where region.identifier == "home" { manager.requestState(for: region) }
        // Den eigenen Stand immer nochmal schicken: Der Server ignoriert Wiederholungen,
        // holt aber nach, falls er einen anderen Stand hat (z. B. verlorene Meldung).
        if defaults.string(forKey: "presence.pending") == nil, let lastState {
            defaults.set(lastState.rawValue, forKey: "presence.pending")
        }
        flushPending()
    }

    var isActive: Bool { homeLocation != nil && authorization == .authorizedAlways }

    /// Fragt nach Erlaubnis und merkt sich den aktuellen Ort als Zuhause.
    func useCurrentLocationAsHome() {
        pendingSaveHome = true
        if authorization == .notDetermined {
            manager.requestWhenInUseAuthorization()
        } else {
            manager.requestLocation()
        }
    }

    /// Richtet die beiden Kreise neu ein, z. B. wenn sich die Vorheiz-Entfernung ändert.
    func configure(preheatKm: Int) {
        for region in manager.monitoredRegions { manager.stopMonitoring(for: region) }
        guard let home = homeLocation, authorization == .authorizedAlways else { return }
        let near = CLCircularRegion(center: home, radius: Self.homeRadius, identifier: "home")
        near.notifyOnEntry = true
        near.notifyOnExit = true
        let far = CLCircularRegion(center: home, radius: min(Double(preheatKm) * 1000, manager.maximumRegionMonitoringDistance), identifier: "approach")
        far.notifyOnEntry = true
        far.notifyOnExit = false
        manager.startMonitoring(for: near)
        manager.startMonitoring(for: far)
        // Ersatz: grobe Standortwechsel (ca. 500 m) wecken die App auch, falls ein Kreis-Ereignis ausbleibt.
        manager.startMonitoringSignificantLocationChanges()
        manager.requestState(for: near)
    }

    func stop() {
        for region in manager.monitoredRegions { manager.stopMonitoring(for: region) }
        manager.stopMonitoringSignificantLocationChanges()
        homeLocation = nil
        defaults.removeObject(forKey: "home.lat")
        defaults.removeObject(forKey: "home.lon")
    }

    private func report(_ state: PresenceState) {
        // "Auf dem Heimweg" nur melden, wenn man vorher unterwegs war.
        if state == .approaching && lastState == .home { return }
        guard state != lastState else { return }
        lastState = state
        defaults.set(state.rawValue, forKey: "presence.last")
        defaults.set(state.rawValue, forKey: "presence.pending")
        flushPending()
    }

    /// Schickt die letzte noch nicht bestätigte Meldung. Holt sich dafür Zeit im Hintergrund.
    private func flushPending() {
        guard let raw = defaults.string(forKey: "presence.pending"), let state = PresenceState(rawValue: raw), let send = onChange else { return }
        var task = UIBackgroundTaskIdentifier.invalid
        task = UIApplication.shared.beginBackgroundTask(withName: "presence") {
            UIApplication.shared.endBackgroundTask(task)
        }
        Task { @MainActor in
            if await send(state), self.defaults.string(forKey: "presence.pending") == raw {
                self.defaults.removeObject(forKey: "presence.pending")
            }
            UIApplication.shared.endBackgroundTask(task)
        }
    }

    /// Zustand aus einem Standort ableiten (für grobe Standortwechsel und das Prüfen beim Öffnen).
    private func evaluate(_ location: CLLocation) {
        guard let home = homeLocation else { return }
        // Ungenaue Werte (z. B. nur Funkzelle) nicht für "zu Hause" nutzen.
        let distance = location.distance(from: CLLocation(latitude: home.latitude, longitude: home.longitude))
        if distance <= Self.homeRadius && location.horizontalAccuracy <= 100 {
            report(.home)
        } else if distance > Self.homeRadius + max(location.horizontalAccuracy, 100), lastState != .approaching {
            // "Auf dem Heimweg" nicht durch einen groben Standort wieder auf "unterwegs" setzen.
            report(.away)
        }
    }

    // MARK: CLLocationManagerDelegate

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        let status = manager.authorizationStatus
        Task { @MainActor in
            self.authorization = status
            if status == .authorizedWhenInUse {
                // Für Geofencing im Hintergrund braucht es "Immer".
                self.manager.requestAlwaysAuthorization()
            }
            if self.pendingSaveHome && (status == .authorizedWhenInUse || status == .authorizedAlways) {
                self.manager.requestLocation()
            }
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let location = locations.last else { return }
        Task { @MainActor in
            guard self.pendingSaveHome else { self.evaluate(location); return }
            self.pendingSaveHome = false
            self.homeLocation = location.coordinate
            self.defaults.set(location.coordinate.latitude, forKey: "home.lat")
            self.defaults.set(location.coordinate.longitude, forKey: "home.lon")
            self.report(.home)
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {}

    nonisolated func locationManager(_ manager: CLLocationManager, didEnterRegion region: CLRegion) {
        let id = region.identifier
        Task { @MainActor in self.report(id == "home" ? .home : .approaching) }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didDetermineState state: CLRegionState, for region: CLRegion) {
        guard region.identifier == "home", state != .unknown else { return }
        Task { @MainActor in self.report(state == .inside ? .home : .away) }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didExitRegion region: CLRegion) {
        guard region.identifier == "home" else { return }
        Task { @MainActor in self.report(.away) }
    }
}
