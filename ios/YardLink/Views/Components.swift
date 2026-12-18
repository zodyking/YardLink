import SwiftUI
import UIKit

enum Format {
    private static let dayTime: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateStyle = .medium
        formatter.timeStyle = .short
        return formatter
    }()

    private static let dayOnly: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateFormat = "EEEE, MMM d"
        return formatter
    }()

    private static let monthDayFormat: DateFormatter = {
        let formatter = DateFormatter()
        formatter.setLocalizedDateFormatFromTemplate("MMdd")
        return formatter
    }()

    private static let shortDayTime: DateFormatter = {
        let formatter = DateFormatter()
        formatter.setLocalizedDateFormatFromTemplate("Mdjmma")
        return formatter
    }()

    private static let iso: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateFormat = "yyyy-MM-dd"
        formatter.locale = Locale(identifier: "en_US_POSIX")
        return formatter
    }()

    static func dateTime(_ date: Date?) -> String {
        guard let date else { return "—" }
        return dayTime.string(from: date)
    }

    /// "12/1, 4:45 PM".
    static func shortDateTime(_ date: Date) -> String {
        shortDayTime.string(from: date)
    }

    /// "11/28".
    static func monthDay(_ date: Date) -> String {
        monthDayFormat.string(from: date)
    }

    static func day(_ date: Date) -> String {
        if Calendar.current.isDateInToday(date) { return "Today" }
        if Calendar.current.isDateInYesterday(date) { return "Yesterday" }
        return dayOnly.string(from: date)
    }

    /// "2026-11-15" → "Today" / "Sunday, Nov 15".
    static func day(iso text: String?) -> String {
        guard let text, let date = iso.date(from: text) else { return "Undated" }
        return day(date)
    }

    /// "2026-11-15" → midnight that day, or nil if it doesn't parse.
    static func date(iso text: String?) -> Date? {
        guard let text else { return nil }
        return iso.date(from: text)
    }
}

/// Label on the left, value on the right; hidden when there is no value.
struct InfoRow: View {
    let label: String
    let value: String?

    /// "Container", "Chassis" and "Seal" rows copy in pieces, as on the web.
    private var copyKind: CopyPart.Kind {
        switch label.lowercased() {
        case "container": return .container
        case "chassis": return .chassis
        case "seal", "seal number": return .seal
        default: return .plain
        }
    }

    var body: some View {
        if let value, !value.isEmpty {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                Text(label)
                    .font(.subheadline)
                    .foregroundColor(Brand.muted)
                    .frame(width: 92, alignment: .leading)
                Text(value)
                    .font(.subheadline.weight(.semibold))
                    .foregroundColor(Brand.navy)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .copyable(value, label: label, kind: copyKind)
            }
        }
    }
}

struct SectionTitle: View {
    let text: String

    var body: some View {
        Text(text.uppercased())
            .font(.caption.weight(.bold))
            .foregroundColor(Brand.muted)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, 4)
    }
}

/// Painted equipment number, in the monospaced face used across the app.
struct EquipmentNumber: View {
    let text: String
    var font: Font = .system(.title3, design: .monospaced)
    /// Names the number in the "copied" note, e.g. Container.
    var label: String? = nil
    /// Off inside a row that opens something, where a tap has to navigate.
    var copyOnTap = true
    var kind: CopyPart.Kind = .plain

    var body: some View {
        Text(text)
            .font(font.weight(.bold))
            .foregroundColor(Brand.navy)
            .copyable(text, label: label, onTap: copyOnTap, kind: kind)
    }
}

/// One line of a history timeline: what, where, who, when.
struct TimelineRow: View {
    let symbol: String
    let title: String
    let lines: [String]
    let date: Date?

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: symbol)
                .foregroundColor(Brand.linkBlue)
                .frame(width: 22)
                .padding(.top, 2)
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundColor(Brand.navy)
                ForEach(lines, id: \.self) { line in
                    Text(line)
                        .font(.footnote)
                        .foregroundColor(Brand.muted)
                }
                Text(Format.dateTime(date))
                    .font(.caption)
                    .foregroundColor(Brand.muted)
            }
            Spacer(minLength: 0)
        }
        .accessibilityElement(children: .combine)
    }
}

extension HistoryEvent {
    /// Steps on the way to a pickup or drop-off, and paperwork, are not
    /// moves of the equipment; the history reads better without them.
    var isShownInHistory: Bool {
        !["PICKUP_STARTED", "DROPOFF_STARTED", "DOCUMENT_ADDED", "STATUS_CHANGE"].contains(eventType)
    }

    /// Where, who, and the other piece of equipment involved.
    func detailLines(showContainer: Bool, showChassis: Bool) -> [String] {
        var lines: [String] = []
        if let locationName, !locationName.isEmpty { lines.append("At \(locationName)") }
        if let driverName, !driverName.isEmpty { lines.append("By \(driverName)") }
        if showContainer, let containerNumber, !containerNumber.isEmpty { lines.append("Container \(containerNumber)") }
        if showChassis, let chassisNumber, !chassisNumber.isEmpty { lines.append("Chassis \(chassisNumber)") }
        if let sealNumber, !sealNumber.isEmpty { lines.append("Seal \(sealNumber)") }
        if let notes, !notes.isEmpty { lines.append(notes) }
        return lines
    }
}

/// Tap to dial a site phone line.
/// A phone line with the two things a driver does with it: ring it, or text
/// it from their own number through the phone's Messages app.
struct PhoneRow: View {
    let label: String
    let number: String?
    /// Written into the text for the driver, e.g. the trip update.
    var messageBody: String = ""

    @State private var texting = false

    private var digits: String { (number ?? "").filter { $0.isNumber || $0 == "+" } }

    var body: some View {
        if let number, !number.isEmpty {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(label).font(.footnote).foregroundColor(Brand.muted)
                    Text(number)
                        .font(.subheadline.weight(.semibold))
                        .foregroundColor(Brand.navy)
                        .copyable(number, label: label)
                }
                Spacer(minLength: 0)

                if MessageComposer.isAvailable {
                    Button {
                        texting = true
                    } label: {
                        Image(systemName: "message.fill")
                    }
                    .buttonStyle(.plain)
                    .foregroundColor(Brand.linkBlue)
                    .frame(width: 44, height: 44)
                    .accessibilityLabel("Text \(label)")
                }

                if let url = URL(string: "tel://\(digits)") {
                    Link(destination: url) {
                        Image(systemName: "phone.fill")
                            .foregroundColor(Brand.linkBlue)
                            .frame(width: 44, height: 44)
                    }
                    .accessibilityLabel("Call \(label)")
                }
            }
            .sheet(isPresented: $texting) {
                MessageComposer(recipients: [digits], body: messageBody)
                    .ignoresSafeArea()
            }
        }
    }
}

/// Centered message for an empty list.
struct EmptyNote: View {
    let title: String
    let detail: String

    var body: some View {
        VStack(spacing: 6) {
            Text(title).font(.headline).foregroundColor(Brand.navy)
            Text(detail).font(.subheadline).foregroundColor(Brand.muted).multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 32)
    }
}

func tripStatusColor(_ status: String) -> Color {
    switch status {
    case "IN_TRANSIT": return Brand.linkBlue
    case "DROPPED_OFF", "COMPLETED": return Brand.ok
    case "CANCELLED", "EXCEPTION": return Brand.danger
    case "DRAFT": return Brand.muted
    default: return Color.orange
    }
}

/// The top of an equipment page: the marking, big and bold the way it is
/// painted on the steel, with what kind of unit it is and where it stands.
/// Tap the number to copy it; long-press for the owner block or the serial.
struct EquipmentHero: View {
    let kind: CopyPart.Kind
    let number: String
    var status: String? = nil
    var statusColor: Color = Brand.sky
    /// Short facts under the number, such as line, size and cargo.
    var tags: [String] = []

    private var kindLabel: String { kind == .chassis ? "CHASSIS" : "CONTAINER" }

    var body: some View {
        VStack(spacing: 14) {
            HStack(spacing: 8) {
                Image(systemName: kind == .chassis ? "truck.box" : "shippingbox.fill")
                Text(kindLabel).tracking(1.2)
            }
            .font(.caption.weight(.bold))
            .foregroundColor(Color.white.opacity(0.75))

            marking
                .copyable(number, label: kind == .chassis ? "Chassis" : "Container", kind: kind)

            if let status {
                HStack(spacing: 6) {
                    Circle().fill(statusColor).frame(width: 7, height: 7)
                    Text(status)
                }
                .font(.subheadline.weight(.bold))
                .foregroundColor(.white)
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(Capsule().fill(Color.white.opacity(0.14)))
            }

            if !tags.isEmpty {
                HStack(spacing: 8) {
                    ForEach(tags, id: \.self) { tag in
                        Text(tag)
                            .font(.footnote.weight(.semibold))
                            .foregroundColor(Brand.navy)
                            .lineLimit(1)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(Capsule().fill(Brand.skyWash))
                    }
                }
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 22)
        .padding(.horizontal, 16)
        .background(
            LinearGradient(colors: [Brand.navy, Brand.navyDeep], startPoint: .top, endPoint: .bottom)
        )
        .clipShape(RoundedRectangle(cornerRadius: Brand.radius, style: .continuous))
        .shadow(color: Brand.navy.opacity(0.25), radius: 12, x: 0, y: 4)
    }

    /// Owner block, serial, and the check digit in its own box, as stencilled
    /// on a container. A chassis is letters then digits.
    @ViewBuilder
    private var marking: some View {
        let compact = kind == .chassis ? Marking.maskChassis(number) : Marking.maskContainer(number)
        let letters = String(compact.prefix(while: { $0.isLetter }))
        let rest = String(compact.dropFirst(letters.count))
        HStack(alignment: .center, spacing: 10) {
            if kind == .container, compact.count == 11 {
                Text(letters)
                Text(String(rest.prefix(6)))
                Text(String(rest.suffix(1)))
                    .padding(.horizontal, 6)
                    .overlay(RoundedRectangle(cornerRadius: 6).stroke(Color.white.opacity(0.85), lineWidth: 2))
            } else if !letters.isEmpty, !rest.isEmpty {
                Text(letters)
                Text(rest)
            } else {
                Text(number)
            }
        }
        .font(.system(size: 38, weight: .heavy, design: .monospaced))
        .foregroundColor(.white)
        .lineLimit(1)
        .minimumScaleFactor(0.5)
    }
}

/// Facts about a unit as an even grid: a small label over a bold value.
/// Facts with no value are left out.
struct FactGrid: View {
    struct Fact: Identifiable {
        let label: String
        let value: String?
        /// Opens that unit's page when tapped, instead of copying.
        var route: EquipmentRoute? = nil
        /// Something missing that should be fixed: shown in amber, tapping
        /// runs this.
        var fix: (() -> Void)? = nil
        var id: String { label }
    }

    let facts: [Fact]

    private var shown: [Fact] { facts.filter { !($0.value ?? "").isEmpty } }

    var body: some View {
        if !shown.isEmpty {
            LazyVGrid(columns: [GridItem(.flexible(), spacing: 12), GridItem(.flexible(), spacing: 12)], alignment: .leading, spacing: 16) {
                ForEach(shown) { fact in
                    if let fix = fact.fix {
                        Button(action: fix) { warningCell(fact) }
                            .buttonStyle(.plain)
                    } else if let route = fact.route {
                        NavigationLink(value: route) { cell(fact, linked: true) }
                            .buttonStyle(.plain)
                    } else {
                        cell(fact, linked: false).copyable(fact.value)
                    }
                }
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .cardSurface()
        }
    }

    private func warningCell(_ fact: Fact) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(fact.label.uppercased())
                .font(.caption2.weight(.bold))
                .tracking(0.6)
                .foregroundColor(Brand.muted)
            Label(fact.value ?? "", systemImage: "exclamationmark.triangle.fill")
                .font(.body.weight(.semibold))
                .foregroundColor(Brand.warn)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }

    private func cell(_ fact: Fact, linked: Bool) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(fact.label.uppercased())
                .font(.caption2.weight(.bold))
                .tracking(0.6)
                .foregroundColor(Brand.muted)
            HStack(spacing: 4) {
                Text(fact.value ?? "")
                    .font(.body.weight(.semibold))
                    .foregroundColor(linked ? Brand.linkBlue : Brand.navy)
                    .lineLimit(2)
                if linked {
                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.bold))
                        .foregroundColor(Brand.linkBlue)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }
}

/// One of a row of even action tiles: icon over a word.
struct ActionTile: View {
    let title: String
    let symbol: String
    var primary = false

    var body: some View {
        VStack(spacing: 6) {
            Image(systemName: symbol)
                .font(.system(size: 18, weight: .semibold))
                .frame(height: 22)
            Text(title)
                .font(.caption.weight(.semibold))
                .lineLimit(1)
                .minimumScaleFactor(0.8)
        }
        .foregroundColor(primary ? .white : Brand.navy)
        .frame(maxWidth: .infinity, minHeight: 68)
        .background(primary ? Brand.linkBlue : Brand.paper)
        .clipShape(RoundedRectangle(cornerRadius: Brand.controlRadius, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: Brand.controlRadius, style: .continuous).stroke(primary ? Color.clear : Brand.line))
        .shadow(color: Brand.navy.opacity(primary ? 0.18 : 0.06), radius: 6, x: 0, y: 2)
        .contentShape(Rectangle())
    }
}

/// The last ShipCSX check for a container: the status as a headline with its
/// colour and when it was checked, terminal, load/empty and waybill as chips,
/// anything else CSX said, and the next thing to do about it.
struct ShipcsxCard: View {
    let snapshot: ShipcsxSnapshot?
    /// Runs a fresh check.
    let onRecheck: () -> Void

    private var tint: Color { ShipcsxBadge.color(snapshot?.tone) }

    private var symbol: String {
        switch snapshot?.tone {
        case .ready: return "checkmark.circle.fill"
        case .attention: return "exclamationmark.triangle.fill"
        case .problem: return "xmark.octagon.fill"
        default: return snapshot == nil ? "questionmark.circle.fill" : "info.circle.fill"
        }
    }

    /// One button that runs the check; its words follow the status.
    private var actionTitle: String {
        guard let snapshot else { return "Check CSX" }
        return snapshot.statusLabel.lowercased().contains("reservation") ? "Add Reservation" : "Recheck"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 12) {
                Image(systemName: symbol)
                    .font(.title2)
                    .foregroundColor(tint)
                    .frame(width: 44, height: 44)
                    .background(tint.opacity(0.12))
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                VStack(alignment: .leading, spacing: 2) {
                    Text(snapshot?.statusLabel ?? "Not checked yet")
                        .font(.title3.weight(.bold))
                        .foregroundColor(Brand.navy)
                        .fixedSize(horizontal: false, vertical: true)
                    Text(subtitle)
                        .font(.caption)
                        .foregroundColor(Brand.muted)
                }
                Spacer(minLength: 0)
            }

            if let snapshot {
                if let error = snapshot.error {
                    Text(error)
                        .font(.footnote)
                        .foregroundColor(Brand.danger)
                }

                let chips = chips(snapshot)
                if !chips.isEmpty {
                    FlowChips(chips: chips)
                }

                if !snapshot.details.isEmpty {
                    LazyVGrid(columns: [GridItem(.flexible(), spacing: 12), GridItem(.flexible(), spacing: 12)], alignment: .leading, spacing: 14) {
                        ForEach(snapshot.details, id: \.label) { item in
                            VStack(alignment: .leading, spacing: 3) {
                                Text(item.label.uppercased())
                                    .font(.caption2.weight(.bold))
                                    .tracking(0.6)
                                    .foregroundColor(Brand.muted)
                                Text(item.value)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundColor(Brand.navy)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                }
            }

            actions
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .cardSurface()
    }

    private var actions: some View {
        Button(action: onRecheck) {
            Label(actionTitle, systemImage: "arrow.clockwise")
        }
        .buttonStyle(PrimaryButtonStyle())
    }

    private func chips(_ snapshot: ShipcsxSnapshot) -> [(symbol: String, text: String)] {
        var chips: [(symbol: String, text: String)] = []
        if let terminal = snapshot.terminalName, !terminal.isEmpty { chips.append(("mappin.and.ellipse", terminal)) }
        if let loadEmpty = snapshot.loadEmptyLabel { chips.append(("shippingbox.fill", loadEmpty)) }
        if let waybill = snapshot.waybillLabel { chips.append(("doc.text.fill", "Waybill \(waybill)")) }
        return chips
    }

    private var subtitle: String {
        guard let snapshot else { return "Not looked up on ShipCSX yet." }
        guard let checkedAt = snapshot.checkedAt else { return "" }
        return "Checked \(Format.shortDateTime(checkedAt))"
    }
}

/// Small rounded chips that wrap onto a second line when they run out of room.
private struct FlowChips: View {
    let chips: [(symbol: String, text: String)]

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) { chipViews }
            VStack(alignment: .leading, spacing: 8) { chipViews }
        }
    }

    private var chipViews: some View {
        ForEach(chips, id: \.text) { chip in
            Label(chip.text, systemImage: chip.symbol)
                .font(.footnote.weight(.semibold))
                .foregroundColor(Brand.navy)
                .lineLimit(1)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(Brand.navy.opacity(0.06))
                .clipShape(Capsule())
        }
    }
}

/// A container's ShipCSX status as a small coloured capsule, for list rows.
struct ShipcsxBadge: View {
    let text: String
    let tone: ShipcsxSnapshot.Tone

    static func color(_ tone: ShipcsxSnapshot.Tone?) -> Color {
        switch tone {
        case .ready: return Brand.ok
        case .attention: return Brand.warn
        case .problem: return Brand.danger
        default: return Brand.muted
        }
    }

    var body: some View {
        Text(text)
            .font(.caption.weight(.bold))
            .foregroundColor(Self.color(tone))
            .lineLimit(1)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(Self.color(tone).opacity(0.12))
            .clipShape(Capsule())
            .accessibilityLabel("ShipCSX: \(text)")
    }
}

/// A small side-on drawing of a rig, in the style of the terminal apps
/// drivers already know: any mix of container, chassis and tractor. Used to
/// show at a glance what each choice leaves behind.
struct RigGlyph: View {
    var container = false
    var chassis = false
    var tractor = false
    var color: Color = Brand.muted.opacity(0.75)

    private let trailerWidth: CGFloat = 44
    private let cabWidth: CGFloat = 18

    var body: some View {
        Canvas { context, _ in
            let wheelY: CGFloat = 25
            var x: CGFloat = 0
            func wheel(_ cx: CGFloat) {
                let ring = Path(ellipseIn: CGRect(x: cx - 3.2, y: wheelY - 3.2, width: 6.4, height: 6.4))
                context.fill(ring, with: .color(color))
                context.fill(Path(ellipseIn: CGRect(x: cx - 1.3, y: wheelY - 1.3, width: 2.6, height: 2.6)), with: .color(.white))
            }
            if container || chassis {
                if container {
                    let box = CGRect(x: x, y: 4, width: trailerWidth, height: chassis ? 15 : 18)
                    context.fill(Path(roundedRect: box, cornerRadius: 1.5), with: .color(color))
                    var rib = box.minX + 3
                    while rib < box.maxX - 2 {
                        context.fill(Path(CGRect(x: rib, y: box.minY + 2, width: 0.9, height: box.height - 4)), with: .color(.white.opacity(0.7)))
                        rib += 3
                    }
                }
                if chassis {
                    context.fill(Path(CGRect(x: x, y: 20, width: trailerWidth + (tractor ? 2 : 0), height: 2.6)), with: .color(color))
                    wheel(x + 6)
                    wheel(x + 13)
                }
                x += trailerWidth + 2
            }
            if tractor {
                var cab = Path()
                cab.move(to: CGPoint(x: x, y: 22.5))
                cab.addLine(to: CGPoint(x: x, y: 14))
                cab.addLine(to: CGPoint(x: x + 4, y: 14))
                cab.addLine(to: CGPoint(x: x + 4, y: 5))
                cab.addLine(to: CGPoint(x: x + 12, y: 5))
                cab.addLine(to: CGPoint(x: x + cabWidth, y: 13))
                cab.addLine(to: CGPoint(x: x + cabWidth, y: 22.5))
                cab.closeSubpath()
                context.fill(cab, with: .color(color))
                context.fill(Path(roundedRect: CGRect(x: x + 8, y: 7.5, width: 4.5, height: 5), cornerRadius: 0.8), with: .color(.white))
                wheel(x + 4)
                wheel(x + 13)
            }
        }
        .frame(width: (container || chassis ? trailerWidth + 2 : 0) + (tractor ? cabWidth : 0), height: 30)
        .frame(width: 64, alignment: .center)
        .accessibilityHidden(true)
    }
}
