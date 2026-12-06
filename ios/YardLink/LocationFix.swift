import CoreLocation

/// Where the phone is, sent along with a pickup or an arrival so the time
/// card can place the stop.
struct GpsFix: Encodable {
    let latitude: Double
    let longitude: Double
    let accuracyMeters: Double?
}

/// One-shot position. The work never waits on it: a declined permission or a
/// slow fix answers nil and the pickup goes ahead without a position.
@MainActor
final class LocationFix: NSObject, CLLocationManagerDelegate {
    static let shared = LocationFix()

    private let manager = CLLocationManager()
    private var waiting: [CheckedContinuation<GpsFix?, Never>] = []
    private var timeout: Task<Void, Never>?

    private override init() {
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyNearestTenMeters
    }

    /// A position from the last minute is used as is, so a tap never waits on
    /// the GPS when the phone already knows where it is. Otherwise a fresh
    /// fix is asked for, giving up after `timeoutSeconds`.
    func current(timeoutSeconds: Double = 3) async -> GpsFix? {
        if let recent = manager.location,
           -recent.timestamp.timeIntervalSinceNow < 60,
           (0...100).contains(recent.horizontalAccuracy) {
            return Self.fix(recent)
        }
        switch manager.authorizationStatus {
        case .denied, .restricted:
            return nil
        case .notDetermined:
            manager.requestWhenInUseAuthorization()
        default:
            manager.requestLocation()
        }

        return await withCheckedContinuation { continuation in
            waiting.append(continuation)
            timeout?.cancel()
            timeout = Task { [weak self] in
                try? await Task.sleep(nanoseconds: UInt64(timeoutSeconds * 1_000_000_000))
                guard !Task.isCancelled else { return }
                self?.finish(nil)
            }
        }
    }

    /// Where the phone last was, however old. Used to rank lists, where a
    /// position from a few minutes ago is plenty; falls back to a quick fresh
    /// fix when the phone has nothing cached.
    func lastKnown() async -> GpsFix? {
        if let cached = manager.location, cached.horizontalAccuracy >= 0,
           -cached.timestamp.timeIntervalSinceNow < 300 {
            return Self.fix(cached)
        }
        // An old cached position can be from another yard hours ago, which
        // would highlight the wrong place; ask for a fresh one instead.
        if let fresh = await current(timeoutSeconds: 5) { return fresh }
        return manager.location.map(Self.fix)
    }

    private func finish(_ fix: GpsFix?) {
        timeout?.cancel()
        timeout = nil
        let pending = waiting
        waiting = []
        pending.forEach { $0.resume(returning: fix) }
    }

    private func authorizationChanged() {
        guard !waiting.isEmpty else { return }
        switch manager.authorizationStatus {
        case .authorizedWhenInUse, .authorizedAlways:
            manager.requestLocation()
        case .denied, .restricted:
            finish(nil)
        default:
            break
        }
    }

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        Task { @MainActor in self.authorizationChanged() }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        let fix = locations.last.map(Self.fix)
        Task { @MainActor in self.finish(fix) }
    }

    private nonisolated static func fix(_ location: CLLocation) -> GpsFix {
        GpsFix(
            latitude: location.coordinate.latitude,
            longitude: location.coordinate.longitude,
            accuracyMeters: location.horizontalAccuracy >= 0 ? location.horizontalAccuracy : nil
        )
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        Task { @MainActor in self.finish(nil) }
    }
}
