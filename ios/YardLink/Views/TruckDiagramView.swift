import SwiftUI

/// The 2D truck the driver taps to inspect: a day-cab tractor pulling an
/// intermodal chassis with a container, seen from the driver's side.
///
/// Each part of the drawing is a zone from the server's catalog. A zone the
/// driver has walked shows a green check; one with defects turns the color
/// of its worst defect and shows how many. Everything is drawn on a fixed
/// 1000 × 360 grid and scaled to the width it is given.
struct TruckDiagramView: View {
    enum Mark: Equatable {
        case unchecked
        case ok
        case defects(count: Int, worst: MaintenanceSeverity)
    }

    /// The mark for each zone id. Zones not listed are unchecked.
    let marks: [String: Mark]
    var selected: String?
    var showsContainer = true
    /// Only the zones with defects get a marker: for a finished report, where
    /// "not checked" markers would just be noise.
    var defectsOnly = false
    let onTap: (String) -> Void

    static let gridWidth: CGFloat = 1000
    static let gridHeight: CGFloat = 360

    var body: some View {
        GeometryReader { geo in
            let scale = geo.size.width / Self.gridWidth
            ZStack(alignment: .topLeading) {
                TruckArtwork(showsContainer: showsContainer)

                ForEach(TruckZoneShape.all.filter { showsContainer || $0.id != "k_box" }) { zone in
                    let mark = marks[zone.id] ?? .unchecked
                    let isSelected = selected == zone.id
                    zone.shape
                        .fill(fill(for: mark, selected: isSelected))
                        .overlay(
                            zone.shape.stroke(
                                isSelected ? Brand.linkBlue : stroke(for: mark),
                                style: StrokeStyle(lineWidth: isSelected ? 2.5 : 1.2, dash: isSelected ? [] : [5, 4])
                            )
                        )
                        .contentShape(zone.shape)
                        .onTapGesture { onTap(zone.id) }
                        .accessibilityElement()
                        .accessibilityLabel(zone.name)
                        .accessibilityValue(accessibilityValue(mark))
                        .accessibilityAddTraits(.isButton)
                }

                ForEach(TruckZoneShape.all.filter { (showsContainer || $0.id != "k_box") && showsPin(marks[$0.id]) }) { zone in
                    ZonePin(mark: marks[zone.id] ?? .unchecked, selected: selected == zone.id)
                        .position(x: zone.anchor.x * scale, y: zone.anchor.y * scale)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
            }
        }
        .aspectRatio(Self.gridWidth / Self.gridHeight, contentMode: .fit)
        .animation(.spring(response: 0.35, dampingFraction: 0.8), value: selected)
        .animation(.easeInOut(duration: 0.25), value: marks)
    }

    private func showsPin(_ mark: Mark?) -> Bool {
        guard defectsOnly else { return true }
        if case .defects = mark { return true }
        return false
    }

    private func fill(for mark: Mark, selected: Bool) -> Color {
        switch mark {
        case .unchecked: return Brand.linkBlue.opacity(selected ? 0.16 : 0.001)
        case .ok: return defectsOnly ? Color.white.opacity(0.001) : Brand.ok.opacity(selected ? 0.22 : 0.08)
        case .defects(_, let worst): return worst.color.opacity(selected ? 0.32 : 0.2)
        }
    }

    private func stroke(for mark: Mark) -> Color {
        switch mark {
        // No outline until a zone has something to say; the pins are enough.
        case .unchecked: return .clear
        case .ok: return defectsOnly ? .clear : Brand.ok.opacity(0.45)
        case .defects(_, let worst): return worst.color.opacity(0.8)
        }
    }

    private func accessibilityValue(_ mark: Mark) -> String {
        switch mark {
        case .unchecked: return "Not inspected"
        case .ok: return "Inspected, no defects"
        case .defects(let count, let worst): return "\(count) \(count == 1 ? "defect" : "defects"), worst \(worst.label)"
        }
    }
}

/// The marker on each zone: an empty ring, a green check, or a count.
private struct ZonePin: View {
    let mark: TruckDiagramView.Mark
    let selected: Bool

    private var isUnchecked: Bool { mark == .unchecked }

    var body: some View {
        ZStack {
            switch mark {
            case .unchecked:
                Circle().fill(Color.white.opacity(0.92)).overlay(Circle().stroke(Brand.linkBlue.opacity(0.55), lineWidth: 1.5))
                Circle().fill(Brand.linkBlue.opacity(0.7)).frame(width: 5, height: 5)
            case .ok:
                Circle().fill(Brand.ok)
                Image(systemName: "checkmark").font(.system(size: 10, weight: .heavy)).foregroundColor(.white)
            case .defects(let count, let worst):
                Circle().fill(worst.color)
                Text("\(count)").font(.system(size: 11, weight: .heavy)).foregroundColor(.white)
            }
        }
        .frame(width: isUnchecked ? 15 : 22, height: isUnchecked ? 15 : 22)
        .shadow(color: Brand.navy.opacity(isUnchecked ? 0.12 : 0.3), radius: 3, x: 0, y: 1)
        .scaleEffect(selected ? 1.25 : 1)
    }
}

// MARK: - Zones on the grid

/// A tappable part of the drawing, in 1000 × 360 grid units.
struct TruckZoneShape: Identifiable {
    let id: String
    let name: String
    let anchor: CGPoint
    let shape: GridShape

    /// Back to front: later zones sit on top and win the tap where they overlap.
    static let all: [TruckZoneShape] = [
        TruckZoneShape(id: "k_box", name: "Container", anchor: CGPoint(x: 660, y: 128),
                       shape: GridShape { $0.addRoundedRect(in: CGRect(x: 336, y: 52, width: 640, height: 152), cornerSize: CGSize(width: 6, height: 6)) }),
        TruckZoneShape(id: "t_cab", name: "Cab exterior", anchor: CGPoint(x: 222, y: 204),
                       shape: GridShape { $0.addRoundedRect(in: CGRect(x: 150, y: 150, width: 148, height: 102), cornerSize: CGSize(width: 8, height: 8)) }),
        TruckZoneShape(id: "t_interior", name: "In-cab and controls", anchor: CGPoint(x: 236, y: 116),
                       shape: GridShape { p in
                           p.move(to: CGPoint(x: 162, y: 150))
                           p.addLine(to: CGPoint(x: 186, y: 80))
                           p.addLine(to: CGPoint(x: 292, y: 76))
                           p.addLine(to: CGPoint(x: 292, y: 150))
                           p.closeSubpath()
                       }),
        TruckZoneShape(id: "t_engine", name: "Engine compartment", anchor: CGPoint(x: 104, y: 202),
                       shape: GridShape { p in
                           p.move(to: CGPoint(x: 48, y: 250))
                           p.addLine(to: CGPoint(x: 48, y: 196))
                           p.addQuadCurve(to: CGPoint(x: 78, y: 166), control: CGPoint(x: 50, y: 170))
                           p.addLine(to: CGPoint(x: 150, y: 160))
                           p.addLine(to: CGPoint(x: 150, y: 250))
                           p.closeSubpath()
                       }),
        TruckZoneShape(id: "t_front", name: "Front end and lights", anchor: CGPoint(x: 24, y: 236),
                       shape: GridShape { $0.addRoundedRect(in: CGRect(x: 6, y: 192, width: 44, height: 92), cornerSize: CGSize(width: 8, height: 8)) }),
        TruckZoneShape(id: "t_frame", name: "Frame and underside", anchor: CGPoint(x: 214, y: 282),
                       shape: GridShape { $0.addRoundedRect(in: CGRect(x: 142, y: 254, width: 134, height: 48), cornerSize: CGSize(width: 8, height: 8)) }),
        TruckZoneShape(id: "t_steer", name: "Steer axle and steering", anchor: CGPoint(x: 100, y: 304),
                       shape: GridShape { $0.addEllipse(in: CGRect(x: 52, y: 254, width: 96, height: 96)) }),
        TruckZoneShape(id: "t_drive", name: "Drive axles", anchor: CGPoint(x: 358, y: 320),
                       shape: GridShape { $0.addRoundedRect(in: CGRect(x: 274, y: 258, width: 168, height: 90), cornerSize: CGSize(width: 40, height: 40)) }),
        TruckZoneShape(id: "t_coupling", name: "Fifth wheel and coupling", anchor: CGPoint(x: 362, y: 224),
                       shape: GridShape { $0.addRoundedRect(in: CGRect(x: 312, y: 206, width: 98, height: 48), cornerSize: CGSize(width: 8, height: 8)) }),
        TruckZoneShape(id: "t_rear", name: "Tractor rear and lights", anchor: CGPoint(x: 452, y: 268),
                       shape: GridShape { $0.addRoundedRect(in: CGRect(x: 436, y: 238, width: 32, height: 74), cornerSize: CGSize(width: 6, height: 6)) }),
        TruckZoneShape(id: "c_front", name: "Chassis front and landing gear", anchor: CGPoint(x: 530, y: 290),
                       shape: GridShape { $0.addRoundedRect(in: CGRect(x: 476, y: 206, width: 92, height: 120), cornerSize: CGSize(width: 8, height: 8)) }),
        TruckZoneShape(id: "c_frame", name: "Chassis frame and twist locks", anchor: CGPoint(x: 668, y: 232),
                       shape: GridShape { $0.addRoundedRect(in: CGRect(x: 568, y: 206, width: 196, height: 46), cornerSize: CGSize(width: 8, height: 8)) }),
        TruckZoneShape(id: "c_axles", name: "Chassis axles and brakes", anchor: CGPoint(x: 852, y: 320),
                       shape: GridShape { $0.addRoundedRect(in: CGRect(x: 766, y: 258, width: 174, height: 90), cornerSize: CGSize(width: 40, height: 40)) }),
        TruckZoneShape(id: "c_rear", name: "Chassis rear and lights", anchor: CGPoint(x: 962, y: 266),
                       shape: GridShape { $0.addRoundedRect(in: CGRect(x: 942, y: 204, width: 46, height: 112), cornerSize: CGSize(width: 6, height: 6)) }),
    ]
}

/// A path drawn on the 1000 × 360 grid, scaled to whatever frame it fills.
struct GridShape: Shape {
    let build: (inout Path) -> Void

    init(_ build: @escaping (inout Path) -> Void) {
        self.build = build
    }

    func path(in rect: CGRect) -> Path {
        var p = Path()
        build(&p)
        let s = rect.width / TruckDiagramView.gridWidth
        return p.applying(CGAffineTransform(scaleX: s, y: s).translatedBy(x: rect.minX / s, y: rect.minY / s))
    }
}

// MARK: - The drawing

/// The truck itself. Purely decorative; the zones on top take the taps.
private struct TruckArtwork: View {
    let showsContainer: Bool

    private let cabBlue = Brand.linkBlue
    private let cabDark = Color(red: 0x00 / 255, green: 0x5F / 255, blue: 0xAD / 255)
    private let glass = Color(red: 0xC9 / 255, green: 0xE6 / 255, blue: 0xFF / 255)
    private let steel = Color(red: 0x2B / 255, green: 0x3A / 255, blue: 0x46 / 255)
    private let tire = Color(red: 0x1A / 255, green: 0x24 / 255, blue: 0x2D / 255)
    private let rim = Color(red: 0xC9 / 255, green: 0xD3 / 255, blue: 0xDB / 255)
    private let boxFill = Color(red: 0xE6 / 255, green: 0xEE / 255, blue: 0xF5 / 255)
    private let boxLine = Color(red: 0xB4 / 255, green: 0xC4 / 255, blue: 0xD2 / 255)
    private let amber = Color(red: 0xF5 / 255, green: 0xA6 / 255, blue: 0x23 / 255)
    private let red = Color(red: 0xE0 / 255, green: 0x3A / 255, blue: 0x2E / 255)

    var body: some View {
        Canvas { context, size in
            let s = size.width / TruckDiagramView.gridWidth
            context.scaleBy(x: s, y: s)

            func rect(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat, _ r: CGFloat = 0) -> Path {
                Path(roundedRect: CGRect(x: x, y: y, width: w, height: h), cornerRadius: r)
            }
            func poly(_ points: [CGPoint]) -> Path {
                var p = Path()
                p.addLines(points)
                p.closeSubpath()
                return p
            }
            func wheel(_ cx: CGFloat) {
                let cy: CGFloat = 300
                context.fill(Path(ellipseIn: CGRect(x: cx - 38, y: cy - 38, width: 76, height: 76)), with: .color(tire))
                context.stroke(Path(ellipseIn: CGRect(x: cx - 31, y: cy - 31, width: 62, height: 62)), with: .color(Color.white.opacity(0.08)), lineWidth: 3)
                context.fill(Path(ellipseIn: CGRect(x: cx - 20, y: cy - 20, width: 40, height: 40)), with: .color(rim))
                context.fill(Path(ellipseIn: CGRect(x: cx - 8, y: cy - 8, width: 16, height: 16)), with: .color(steel))
                for i in 0..<8 {
                    let a = Double(i) * .pi / 4
                    let p = CGPoint(x: cx + 14 * CGFloat(cos(a)), y: cy + 14 * CGFloat(sin(a)))
                    context.fill(Path(ellipseIn: CGRect(x: p.x - 2.2, y: p.y - 2.2, width: 4.4, height: 4.4)), with: .color(steel.opacity(0.8)))
                }
            }

            // Ground shadow.
            context.fill(Path(ellipseIn: CGRect(x: 10, y: 330, width: 975, height: 18)), with: .color(Brand.navy.opacity(0.08)))

            // ---- Container ----
            if showsContainer {
                context.fill(rect(336, 52, 640, 152, 4), with: .color(boxFill))
                for x in stride(from: CGFloat(352), through: 930, by: 14) {
                    context.stroke(Path { $0.move(to: CGPoint(x: x, y: 60)); $0.addLine(to: CGPoint(x: x, y: 196)) }, with: .color(boxLine), lineWidth: 1.4)
                }
                context.fill(rect(336, 52, 640, 9), with: .color(boxLine))
                context.fill(rect(336, 195, 640, 9), with: .color(boxLine))
                // Doors and locking bars at the rear.
                context.fill(rect(940, 61, 36, 134), with: .color(boxFill))
                context.stroke(rect(940, 61, 36, 134), with: .color(boxLine), lineWidth: 1.6)
                for x in [CGFloat(950), 966] {
                    context.fill(rect(x - 1.5, 64, 3, 128), with: .color(steel.opacity(0.55)))
                    context.fill(rect(x - 4, 124, 8, 10, 2), with: .color(steel.opacity(0.7)))
                }
                // Corner castings.
                for (x, y) in [(CGFloat(336), CGFloat(52)), (966, 52), (336, 194), (966, 194)] {
                    context.fill(rect(x, y, 10, 10, 1.5), with: .color(steel.opacity(0.55)))
                }
                context.stroke(rect(336, 52, 640, 152, 4), with: .color(boxLine), lineWidth: 2)
            }

            // ---- Chassis ----
            context.fill(rect(330, 206, 150, 16, 2), with: .color(steel))           // gooseneck
            context.fill(poly([CGPoint(x: 478, y: 206), CGPoint(x: 506, y: 222), CGPoint(x: 506, y: 238), CGPoint(x: 478, y: 222)]), with: .color(steel))
            context.fill(rect(504, 222, 474, 16, 2), with: .color(steel))           // main rails
            for x in stride(from: CGFloat(560), through: 940, by: 60) {              // crossmembers
                context.fill(rect(x, 226, 4, 8), with: .color(Color.white.opacity(0.18)))
            }
            // Landing gear.
            context.fill(rect(524, 238, 9, 78, 2), with: .color(steel))
            context.fill(rect(512, 314, 34, 7, 2), with: .color(steel))
            context.fill(rect(533, 250, 18, 5, 2), with: .color(steel.opacity(0.8)))
            context.fill(rect(548, 246, 4, 14, 1), with: .color(steel.opacity(0.8)))
            // Chassis suspension and wheels.
            context.fill(rect(790, 238, 124, 10, 3), with: .color(steel.opacity(0.85)))
            wheel(812)
            wheel(892)
            // Rear bolster, underride guard, lights, mud flap.
            context.fill(rect(962, 206, 16, 34, 2), with: .color(steel))
            context.fill(rect(964, 238, 6, 50), with: .color(steel))
            context.fill(rect(948, 284, 30, 8, 2), with: .color(steel))
            context.fill(rect(941, 260, 5, 48, 1), with: .color(tire))
            context.fill(rect(976, 210, 6, 10, 1), with: .color(red))
            context.fill(rect(976, 222, 6, 8, 1), with: .color(amber))
            // Conspicuity tape along the rail.
            for x in stride(from: CGFloat(600), through: 900, by: 24) {
                context.fill(rect(x, 230, 12, 4), with: .color(x.truncatingRemainder(dividingBy: 48) == 0 ? red : Color.white.opacity(0.85)))
            }

            // ---- Tractor ----
            // Frame rail.
            context.fill(rect(40, 250, 400, 14, 2), with: .color(steel))
            // Fifth wheel.
            context.fill(rect(326, 236, 70, 12, 3), with: .color(Color(red: 0x45 / 255, green: 0x55 / 255, blue: 0x62 / 255)))
            context.fill(rect(352, 228, 18, 8, 2), with: .color(steel))
            // Air lines from the back of the cab to the chassis.
            var lines = Path()
            lines.move(to: CGPoint(x: 296, y: 120))
            lines.addQuadCurve(to: CGPoint(x: 336, y: 210), control: CGPoint(x: 330, y: 130))
            context.stroke(lines, with: .color(red), lineWidth: 2.5)
            var lines2 = Path()
            lines2.move(to: CGPoint(x: 296, y: 128))
            lines2.addQuadCurve(to: CGPoint(x: 340, y: 210), control: CGPoint(x: 324, y: 150))
            context.stroke(lines2, with: .color(Brand.linkBlue), lineWidth: 2.5)

            // Hood.
            var hood = Path()
            hood.move(to: CGPoint(x: 40, y: 252))
            hood.addLine(to: CGPoint(x: 40, y: 200))
            hood.addQuadCurve(to: CGPoint(x: 74, y: 166), control: CGPoint(x: 42, y: 170))
            hood.addLine(to: CGPoint(x: 160, y: 158))
            hood.addLine(to: CGPoint(x: 160, y: 252))
            hood.closeSubpath()
            context.fill(hood, with: .linearGradient(Gradient(colors: [cabBlue, cabDark]), startPoint: CGPoint(x: 100, y: 158), endPoint: CGPoint(x: 100, y: 252)))
            context.stroke(Path { $0.move(to: CGPoint(x: 70, y: 196)); $0.addLine(to: CGPoint(x: 156, y: 190)) }, with: .color(Color.white.opacity(0.25)), lineWidth: 2)
            // Grille, headlight, bumper.
            context.fill(rect(34, 198, 12, 50, 3), with: .color(rim))
            for y in stride(from: CGFloat(204), through: 240, by: 6) {
                context.fill(rect(36, y, 8, 2), with: .color(steel.opacity(0.5)))
            }
            context.fill(rect(44, 220, 20, 13, 4), with: .color(Color(red: 1, green: 0.96, blue: 0.78)))
            context.fill(rect(60, 236, 8, 6, 2), with: .color(amber))
            context.fill(rect(12, 250, 40, 28, 5), with: .color(rim))
            context.fill(rect(12, 262, 40, 3), with: .color(steel.opacity(0.25)))

            // Cab.
            let cab = poly([CGPoint(x: 158, y: 252), CGPoint(x: 158, y: 150), CGPoint(x: 184, y: 74), CGPoint(x: 290, y: 68), CGPoint(x: 296, y: 72), CGPoint(x: 296, y: 252)])
            context.fill(cab, with: .linearGradient(Gradient(colors: [cabBlue, cabDark]), startPoint: CGPoint(x: 230, y: 68), endPoint: CGPoint(x: 230, y: 252)))
            context.fill(poly([CGPoint(x: 166, y: 146), CGPoint(x: 189, y: 84), CGPoint(x: 226, y: 82), CGPoint(x: 226, y: 146)]), with: .color(glass))
            context.fill(rect(234, 86, 52, 60, 6), with: .color(glass))
            context.fill(poly([CGPoint(x: 194, y: 90), CGPoint(x: 206, y: 90), CGPoint(x: 186, y: 140), CGPoint(x: 176, y: 140)]), with: .color(Color.white.opacity(0.45)))
            context.stroke(rect(230, 80, 62, 168, 6), with: .color(Color.white.opacity(0.3)), lineWidth: 1.5)
            context.fill(rect(274, 160, 12, 4, 2), with: .color(Color.white.opacity(0.7)))       // door handle
            context.fill(rect(176, 62, 116, 10, 4), with: .color(cabDark))                          // roof
            for x in [CGFloat(196), 230, 264] { context.fill(rect(x, 56, 12, 6, 2), with: .color(amber)) } // roof lamps
            // Mirror.
            context.fill(rect(146, 96, 10, 44, 3), with: .color(steel))
            context.stroke(Path { $0.move(to: CGPoint(x: 156, y: 112)); $0.addLine(to: CGPoint(x: 172, y: 112)) }, with: .color(steel), lineWidth: 3)
            // Steps and fuel tank.
            context.fill(rect(198, 254, 28, 6, 2), with: .color(rim))
            context.fill(rect(198, 268, 28, 6, 2), with: .color(rim))
            context.fill(rect(232, 254, 64, 34, 16), with: .linearGradient(Gradient(colors: [Color.white, rim]), startPoint: CGPoint(x: 0, y: 254), endPoint: CGPoint(x: 0, y: 288)))
            context.stroke(rect(232, 254, 64, 34, 16), with: .color(steel.opacity(0.3)), lineWidth: 1)
            context.fill(rect(248, 254, 4, 34), with: .color(steel.opacity(0.4)))
            context.fill(rect(278, 254, 4, 34), with: .color(steel.opacity(0.4)))
            // Exhaust stack.
            context.fill(rect(298, 26, 10, 226, 3), with: .linearGradient(Gradient(colors: [rim, Color.white, rim]), startPoint: CGPoint(x: 298, y: 0), endPoint: CGPoint(x: 308, y: 0)))
            // Fenders over the drives, rear light, mud flap.
            var fender = Path()
            fender.addArc(center: CGPoint(x: 358, y: 300), radius: 92, startAngle: .degrees(200), endAngle: .degrees(340), clockwise: false)
            context.stroke(fender, with: .color(steel), lineWidth: 6)
            context.fill(rect(442, 260, 5, 48, 1), with: .color(tire))
            context.fill(rect(432, 244, 10, 8, 1), with: .color(red))

            wheel(100)
            wheel(318)
            wheel(398)
        }
        .accessibilityHidden(true)
    }
}

// MARK: - Tire position picker

/// Tire and wheel-end positions drawn as the axles look from above, so
/// "Drive 2 right inner" is a tap on the right tire instead of a word to find.
struct AxlePositionPicker: View {
    let positions: [String]
    @Binding var selection: String?

    /// Groups positions by axle ("Drive 1", "Axle 2", "Steer"), keeping order.
    private var axles: [(name: String, left: [String], right: [String])] {
        var order: [String] = []
        var groups: [String: (left: [String], right: [String])] = [:]
        for position in positions {
            let lower = position.lowercased()
            let side = lower.contains("left") ? "left" : lower.contains("right") ? "right" : "left"
            let name = position
                .replacingOccurrences(of: " left outer", with: "")
                .replacingOccurrences(of: " left inner", with: "")
                .replacingOccurrences(of: " right inner", with: "")
                .replacingOccurrences(of: " right outer", with: "")
                .replacingOccurrences(of: " left", with: "")
                .replacingOccurrences(of: " right", with: "")
                .replacingOccurrences(of: "Left ", with: "")
                .replacingOccurrences(of: "Right ", with: "")
            if groups[name] == nil {
                order.append(name)
                groups[name] = ([], [])
            }
            if side == "left" { groups[name]!.left.append(position) } else { groups[name]!.right.append(position) }
        }
        return order.map { (name: $0.capitalized, left: groups[$0]!.left, right: groups[$0]!.right) }
    }

    var body: some View {
        VStack(spacing: 10) {
            HStack {
                Text("LEFT · DRIVER").font(.system(size: 9, weight: .bold)).tracking(0.6).foregroundColor(Brand.muted)
                Spacer()
                Image(systemName: "arrow.up").font(.caption2.weight(.bold)).foregroundColor(Brand.muted)
                Text("FRONT").font(.system(size: 9, weight: .bold)).tracking(0.6).foregroundColor(Brand.muted)
                Spacer()
                Text("RIGHT · PASSENGER").font(.system(size: 9, weight: .bold)).tracking(0.6).foregroundColor(Brand.muted)
            }
            ForEach(axles, id: \.name) { axle in
                HStack(spacing: 6) {
                    HStack(spacing: 4) {
                        ForEach(axle.left, id: \.self) { tireButton($0) }
                    }
                    ZStack {
                        Rectangle().fill(Brand.navy.opacity(0.75)).frame(height: 6)
                        Text(axle.name)
                            .font(.caption2.weight(.bold))
                            .foregroundColor(Brand.navy)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Brand.paper)
                            .clipShape(Capsule())
                    }
                    .frame(maxWidth: .infinity)
                    HStack(spacing: 4) {
                        ForEach(axle.right, id: \.self) { tireButton($0) }
                    }
                }
            }
        }
        .padding(12)
        .background(Brand.mist)
        .clipShape(RoundedRectangle(cornerRadius: Brand.controlRadius, style: .continuous))
    }

    private func tireButton(_ position: String) -> some View {
        let on = selection == position
        return Button {
            selection = on ? nil : position
        } label: {
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(on ? Brand.linkBlue : Brand.navy)
                .frame(width: 22, height: 46)
                .overlay(
                    VStack(spacing: 4) {
                        ForEach(0..<4, id: \.self) { _ in
                            Rectangle().fill(Color.white.opacity(on ? 0.5 : 0.18)).frame(height: 2)
                        }
                    }
                    .padding(.horizontal, 4)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .stroke(on ? Brand.sky : Color.clear, lineWidth: 3)
                )
                .frame(minWidth: 30, minHeight: 50)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(position)
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}
