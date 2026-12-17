import CoreLocation
import Foundation
import Observation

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
    var onChange: ((PresenceState) -> Void)?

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
    }

    func stop() {
        for region in manager.monitoredRegions { manager.stopMonitoring(for: region) }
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
        onChange?(state)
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
            guard self.pendingSaveHome else { return }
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

    nonisolated func locationManager(_ manager: CLLocationManager, didExitRegion region: CLRegion) {
        guard region.identifier == "home" else { return }
        Task { @MainActor in self.report(.away) }
    }
}
