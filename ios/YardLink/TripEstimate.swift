import CoreLocation
import Foundation

/// How far the drop-off is and how long it will take.
///
/// The real answer comes from the Yard Link server, which routes with its own
/// Valhalla and the company's truck profile, so the phone asks nobody but its
/// server. When the server cannot answer (no signal, routing still starting)
/// the phone works it out itself: the straight line stretched by a road
/// factor, and the driver's own recent speed once they are moving.
enum TripEstimate {
    /// Roads run about a third longer than the crow flies.
    static let roadFactor = 1.3
    /// 30 mph, in metres per second, until the phone has seen the driver move.
    static let fallbackSpeed = 13.4
    /// Below this the driver is stopped or crawling and the reading says little.
    static let movingSpeed = 2.0
    private static let slowest = 6.0
    private static let fastest = 30.0

    struct Route {
        let meters: Double
        let seconds: TimeInterval
    }

    /// Ask the Yard Link server for the truck distance and time.
    static func route(fromLatitude lat: Double, longitude lon: Double, to site: ArrivalWatch.WatchedSite) async -> Route? {
        guard let api = SharedStore.serverURL.map({ APIClient(baseURL: $0) }) else { return nil }
        let request = RoutingEtaRequest(
            from: RoutingPoint(latitude: lat, longitude: lon),
            to: RoutingPoint(latitude: site.latitude, longitude: site.longitude)
        )
        guard let answer: RoutingEtaReply = try? await api.post("/api/routing/eta", body: request),
              answer.meters > 0, answer.seconds > 0 else { return nil }
        return Route(meters: answer.meters, seconds: answer.seconds)
    }

    static func straightMeters(fromLatitude lat: Double, longitude lon: Double, to site: ArrivalWatch.WatchedSite) -> Double {
        CLLocation(latitude: lat, longitude: lon).distance(from: CLLocation(latitude: site.latitude, longitude: site.longitude))
    }

    /// Smooth the driver's speed so a red light does not double the time.
    static func smoothed(_ average: Double?, with reading: Double) -> Double? {
        guard reading >= movingSpeed else { return average }
        let clamped = min(fastest, max(slowest, reading))
        guard let average else { return clamped }
        return average * 0.8 + clamped * 0.2
    }

    static func seconds(forMeters meters: Double, speed: Double?) -> TimeInterval {
        max(60, meters / (speed ?? fallbackSpeed))
    }
}
