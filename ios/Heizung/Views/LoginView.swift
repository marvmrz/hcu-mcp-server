import AuthenticationServices
import SwiftUI

struct LoginView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.webAuthenticationSession) private var webAuth
    @AppStorage("server") private var server = "https://hcu.marvinmerz.dev"
    @State private var name = ""
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        ScrollView {
            VStack(spacing: 18) {
                AppIcon().padding(.top, 60)
                Text("Heizung verbinden").font(.largeTitle.bold())
                Text("Jedes iPhone bekommt einen eigenen Zugang. Du brauchst einmalig die PIN aus HCUweb (Plugin-Einstellungen).")
                    .font(.callout).foregroundStyle(Theme.secondary).multilineTextAlignment(.center)

                VStack(alignment: .leading, spacing: 6) {
                    Text("Name dieses Zugangs").font(.footnote.weight(.semibold)).foregroundStyle(Theme.secondary)
                    TextField("z. B. Katrin", text: $name)
                        .textContentType(.givenName)
                        .padding(12).background(Theme.card, in: RoundedRectangle(cornerRadius: 12))
                    Text("Server").font(.footnote.weight(.semibold)).foregroundStyle(Theme.secondary).padding(.top, 8)
                    TextField("https://…", text: $server)
                        .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                        .padding(12).background(Theme.card, in: RoundedRectangle(cornerRadius: 12))
                }

                if let error {
                    Text(error).font(.callout).foregroundStyle(Theme.accent).frame(maxWidth: .infinity, alignment: .leading)
                }

                Button(action: signIn) {
                    HStack {
                        if busy { ProgressView().tint(.white) }
                        Text("Mit PIN verbinden")
                    }
                    .font(.headline).frame(maxWidth: .infinity, minHeight: 52)
                }
                .buttonStyle(.borderedProminent).tint(Theme.ink)
                .disabled(busy || name.trimmingCharacters(in: .whitespaces).isEmpty)

                Button("Erst mal ansehen (Demo)") { model.startDemo() }
                    .font(.callout.weight(.medium)).padding(.top, 4)
            }
            .padding(.horizontal, 24)
        }
        .background(Theme.background.ignoresSafeArea())
    }

    private func signIn() {
        guard let url = URL(string: server.trimmingCharacters(in: .whitespaces)), url.scheme == "https" else {
            error = "Bitte eine https-Adresse eingeben."
            return
        }
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                let result = try await OAuth.signIn(server: url, deviceName: "iPhone \(name.trimmingCharacters(in: .whitespaces))", session: webAuth)
                model.finishSignIn(result)
            } catch let e as ASWebAuthenticationSessionError where e.code == .canceledLogin {
                // Abgebrochen: nichts anzeigen.
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}

struct UnlockView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(spacing: 18) {
            Spacer()
            AppIcon()
            Text("Willkommen zurück").font(.largeTitle.bold())
            if let device = model.deviceName {
                Text(device).foregroundStyle(Theme.secondary)
            }
            Spacer()
            Button {
                Task { await model.unlock() }
            } label: {
                Label("Mit Face ID öffnen", systemImage: "faceid").font(.headline).frame(maxWidth: .infinity, minHeight: 52)
            }
            .buttonStyle(.borderedProminent).tint(Theme.ink)
            Button("Abmelden", role: .destructive) { model.signOut() }.font(.callout)
        }
        .padding(24)
        .background(Theme.background.ignoresSafeArea())
        .task { await model.unlock() }
    }
}

struct AppIcon: View {
    var body: some View {
        Image(systemName: "house.fill")
            .font(.system(size: 36, weight: .semibold))
            .foregroundStyle(.white)
            .frame(width: 84, height: 84)
            .background(Theme.accent, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
            .accessibilityHidden(true)
    }
}
