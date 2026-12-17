import AuthenticationServices
import CryptoKit
import Foundation
import SwiftUI

/// Anmeldung am HCU-Server: OAuth 2.1 mit PKCE. Die PIN aus HCUweb wird auf der
/// Anmeldeseite des Servers eingegeben, die App sieht sie nie.
enum OAuth {
    static let scheme = "dev.marvinmerz.heizung"
    static let redirect = "\(scheme):/oauth"

    struct TokenResponse: Decodable {
        var access_token: String
        var refresh_token: String
        var expires_in: Int
    }

    struct Result {
        var access: StoredAccess
        var token: TokenResponse
    }

    /// Kompletter Ablauf: App registrieren, Anmeldeseite zeigen, Code gegen Tokens tauschen.
    @MainActor
    static func signIn(server: URL, deviceName: String, session: WebAuthenticationSession) async throws -> Result {
        let clientId = try await register(server: server, name: deviceName)

        let verifier = randomString(48)
        let challenge = Data(SHA256.hash(data: Data(verifier.utf8))).base64URL
        let state = randomString(16)

        var url = URLComponents(url: server.appending(path: "authorize"), resolvingAgainstBaseURL: false)!
        url.queryItems = [
            .init(name: "response_type", value: "code"),
            .init(name: "client_id", value: clientId),
            .init(name: "redirect_uri", value: redirect),
            .init(name: "code_challenge", value: challenge),
            .init(name: "code_challenge_method", value: "S256"),
            .init(name: "state", value: state),
        ]

        let callback = try await session.authenticate(using: url.url!, callbackURLScheme: scheme, preferredBrowserSession: .ephemeral)
        let items = URLComponents(url: callback, resolvingAgainstBaseURL: false)?.queryItems ?? []
        guard items.first(where: { $0.name == "state" })?.value == state,
              let code = items.first(where: { $0.name == "code" })?.value
        else { throw ServiceError(message: "Die Anmeldung wurde abgebrochen.") }

        let token = try await self.token(server: server, form: [
            "grant_type": "authorization_code",
            "code": code,
            "client_id": clientId,
            "redirect_uri": redirect,
            "code_verifier": verifier,
        ])
        let access = StoredAccess(server: server, clientId: clientId, refreshToken: token.refresh_token, device: deviceName)
        return Result(access: access, token: token)
    }

    private static func register(server: URL, name: String) async throws -> String {
        var request = URLRequest(url: server.appending(path: "register"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try JSONSerialization.data(withJSONObject: ["client_name": name, "redirect_uris": [redirect]])
        let (data, response) = try await URLSession.shared.data(for: request)
        struct Reg: Decodable { var client_id: String }
        guard (response as? HTTPURLResponse)?.statusCode == 201, let reg = try? JSONDecoder().decode(Reg.self, from: data) else {
            throw ServiceError(message: "Der Server lässt die App noch nicht zu. Er braucht das App-Update (Anmeldung für iOS).")
        }
        return reg.client_id
    }

    static func token(server: URL, form: [String: String]) async throws -> TokenResponse {
        var request = URLRequest(url: server.appending(path: "token"))
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "content-type")
        var body = URLComponents()
        body.queryItems = form.map { URLQueryItem(name: $0.key, value: $0.value) }
        request.httpBody = Data((body.percentEncodedQuery ?? "").replacingOccurrences(of: "+", with: "%2B").utf8)
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200, let token = try? JSONDecoder().decode(TokenResponse.self, from: data) else {
            throw ServiceError.signedOut
        }
        return token
    }

    private static func randomString(_ bytes: Int) -> String {
        var data = Data(count: bytes)
        _ = data.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, bytes, $0.baseAddress!) }
        return data.base64URL
    }
}

extension Data {
    var base64URL: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
}
