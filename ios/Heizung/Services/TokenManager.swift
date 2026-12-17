import Foundation

/// Hält das kurzlebige Zugangstoken im Speicher und erneuert es mit dem Refresh-Token.
/// Der Server tauscht das Refresh-Token bei jeder Erneuerung aus, deshalb läuft das
/// hier strikt nacheinander (actor) und das neue Token wird sofort gespeichert.
actor TokenManager {
    private var access: StoredAccess
    private var accessToken: String?
    private var expires: Date = .distantPast
    private var refreshing: Task<String, Error>?

    init(access: StoredAccess, accessToken: String? = nil, expiresIn: TimeInterval = 0) {
        self.access = access
        self.accessToken = accessToken
        self.expires = Date().addingTimeInterval(expiresIn - 60)
    }

    func accessToken(forceRefresh: Bool) async throws -> String {
        if !forceRefresh, let accessToken, Date() < expires { return accessToken }
        if let refreshing { return try await refreshing.value }
        let task = Task { try await self.refresh() }
        refreshing = task
        defer { refreshing = nil }
        return try await task.value
    }

    private func refresh() async throws -> String {
        let response = try await OAuth.token(server: access.server, form: [
            "grant_type": "refresh_token",
            "refresh_token": access.refreshToken,
            "client_id": access.clientId,
        ])
        access.refreshToken = response.refresh_token
        Keychain.save(access)
        accessToken = response.access_token
        expires = Date().addingTimeInterval(TimeInterval(response.expires_in) - 60)
        return response.access_token
    }
}
