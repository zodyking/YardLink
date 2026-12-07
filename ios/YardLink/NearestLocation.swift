import CoreLocation

/// Pulls the closest location to the top of a pick list, so a driver standing
/// in a yard finds it first. Uses the phone's last known position; with no
/// position, or nothing close, the list is left exactly as it was.
struct NearestLocation: Equatable {
    /// Farther than this and "nearest" stops meaning "where I am".
    static let maxMeters: Double = 48_000

    let id: String
    let meters: Double

    /// "NEAREST · 0.4 mi", or "NEAREST · 300 ft" when practically there.
    var badge: String {
        let miles = meters / 1609.344
        if miles < 0.1 { return "NEAREST · \(Int((meters * 3.28084 / 50).rounded() * 50)) ft" }
        return "NEAREST · " + (miles < 10 ? String(format: "%.1f", miles) : String(Int(miles.rounded()))) + " mi"
    }

    static func find(in items: [LocationListItem], near fix: GpsFix?) -> NearestLocation? {
        guard let fix else { return nil }
        let here = CLLocation(latitude: fix.latitude, longitude: fix.longitude)
        var best: NearestLocation?
        for item in items {
            guard let latitude = item.latitude, let longitude = item.longitude,
                  !(latitude == 0 && longitude == 0) else { continue }
            let meters = here.distance(from: CLLocation(latitude: latitude, longitude: longitude))
            if meters <= maxMeters, meters < (best?.meters ?? .infinity) {
                best = NearestLocation(id: item.id, meters: meters)
            }
        }
        return best
    }

    /// The list with the nearest location first. The nearest is chosen
    /// from the rows being shown, so a list that leaves a location out (the
    /// drop-off list leaves out the pickup) still highlights the next closest.
    /// Only while nobody is searching, so a typed search is never rearranged.
    static func lifted(_ items: [LocationListItem], near fix: GpsFix?, searching: Bool) -> (items: [LocationListItem], nearest: NearestLocation?) {
        guard !searching, let nearest = find(in: items, near: fix),
              let index = items.firstIndex(where: { $0.id == nearest.id }) else { return (items, nil) }
        var copy = items
        copy.insert(copy.remove(at: index), at: 0)
        return (copy, nearest)
    }

    /// The badge for one row, when that row is the nearest.
    static func badge(for item: LocationListItem, nearest: NearestLocation?) -> String? {
        guard let nearest, nearest.id == item.id else { return nil }
        return nearest.badge
    }
}
