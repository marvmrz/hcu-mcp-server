import Foundation
import LocalAuthentication
import Observation

/// Zentraler Zustand der App: Anmeldung, Sperre und die zuletzt geladenen Daten.
@MainActor
@Observable
final class AppModel {
    enum Phase { case signedOut, locked, ready }

    var phase: Phase
    var service: any HomeService = DemoService()
    var isDemo = false
    var home: HomeState?
    var error: String?
    var deviceName: String?

    let presence = PresenceMonitor()

    init() {
        if let stored = Keychain.load() {
            phase = .locked
            deviceName = stored.device
            service = LiveService(baseURL: stored.server, tokens: TokenManager(access: stored))
        } else {
            phase = .signedOut
        }
        presence.onChange = { [weak self] state in
            Task { try? await self?.service.reportPresence(state) }
        }
    }

    // MARK: Anmeldung

    func finishSignIn(_ result: OAuth.Result) {
        Keychain.save(result.access)
        deviceName = result.access.device
        let tokens = TokenManager(access: result.access, accessToken: result.token.access_token, expiresIn: TimeInterval(result.token.expires_in))
        service = LiveService(baseURL: result.access.server, tokens: tokens)
        isDemo = false
        phase = .ready
        Task { await refresh() }
    }

    func startDemo() {
        service = DemoService()
        isDemo = true
        deviceName = "Demo"
        phase = .ready
        Task { await refresh() }
    }

    func signOut() {
        Keychain.delete()
        presence.stop()
        home = nil
        isDemo = false
        phase = .signedOut
    }

    // MARK: Face ID

    func lock() {
        if phase == .ready && !isDemo { phase = .locked }
    }

    func unlock() async {
        let context = LAContext()
        context.localizedCancelTitle = "Abbrechen"
        do {
            // Face ID, bei Problemen fällt iOS auf den Gerätecode zurück.
            let ok = try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "Heizung entsperren")
            if ok {
                phase = .ready
                await refresh()
            }
        } catch {
            self.error = nil
        }
    }

    // MARK: Daten

    func refresh() async {
        do {
            home = try await service.home()
            error = nil
        } catch {
            show(error)
        }
    }

    /// Führt eine Änderung aus und lädt danach den Stand neu.
    func perform(_ action: @escaping () async throws -> Void) async {
        do {
            try await action()
            await refresh()
        } catch {
            show(error)
        }
    }

    func show(_ error: Error) {
        if (error as? ServiceError)?.message == ServiceError.signedOut.message {
            signOut()
        }
        self.error = error.localizedDescription
    }
}
