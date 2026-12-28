import SwiftUI

@main
struct HeizungApp: App {
    @State private var model = AppModel()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .tint(Theme.accent)
                .onChange(of: scenePhase, initial: true) { _, phase in
                    // Beim Verlassen der App sperren, beim Zurückkommen erneut Face ID verlangen.
                    if phase == .background { model.lock() }
                    if phase == .active { model.presence.sync() }
                }
        }
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        switch model.phase {
        case .signedOut:
            LoginView()
        case .locked:
            UnlockView()
        case .ready:
            MainTabView()
        }
    }
}

struct MainTabView: View {
    var body: some View {
        TabView {
            HomeView().tabItem { Label("Zuhause", systemImage: "house") }
            ModesView().tabItem { Label("Modi", systemImage: "slider.horizontal.3") }
            PresenceView().tabItem { Label("Anwesenheit", systemImage: "location") }
            WeatherView().tabItem { Label("Wetter", systemImage: "cloud.sun") }
            AIView().tabItem { Label("KI", systemImage: "sparkles") }
        }
    }
}
