import SwiftUI

/// Tools > Maintenance: the driver's inspections and the repair tickets they
/// opened. Open tickets first, with the ones waiting on the driver's own
/// check of a repair called out at the top.
struct MaintenanceReportsView: View {
    @EnvironmentObject private var model: AppModel

    enum Filter: String, CaseIterable {
        case active, closed, all

        var label: String {
            switch self {
            case .active: return "Open"
            case .closed: return "Closed"
            case .all: return "All"
            }
        }
    }

    @State private var filter: Filter = .active
    @State private var list: MaintenanceList?
    @State private var loading = true
    @State private var errorMessage: String?
    @State private var inspecting = false
    @State private var path: [String] = []

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if let errorMessage { ErrorBanner(message: errorMessage) }

                hero

                if let list, list.counts.awaitingCheck > 0, filter != .closed {
                    Banner(
                        kind: .info,
                        title: "\(list.counts.awaitingCheck) \(list.counts.awaitingCheck == 1 ? "repair needs" : "repairs need") your check",
                        message: "The shop marked them repaired. Look them over and say whether they were fixed correctly."
                    )
                }

                SegmentChoice(
                    options: Filter.allCases.map { (value: $0, label: $0.label) },
                    selected: filter,
                    onSelect: { filter = $0 }
                )

                if loading && list == nil {
                    ProgressView().frame(maxWidth: .infinity, minHeight: 160)
                } else if let list, list.reports.isEmpty {
                    EmptyNote(
                        title: filter == .active ? "No open tickets" : "No inspections yet",
                        detail: "Start an inspection, tap the parts of the truck, and anything you write up becomes a ticket you can follow until it's fixed."
                    )
                } else if let list {
                    ForEach(list.reports) { report in
                        Button { path.append(report.id) } label: {
                            MaintenanceTicketRow(report: report)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .padding(16)
            .padding(.bottom, 80)
        }
        .screenBackground()
        .navigationTitle("Maintenance")
        .navigationBarTitleDisplayMode(.inline)
        .lightBar()
        .safeAreaInset(edge: .bottom) {
            BottomBar {
                Button {
                    inspecting = true
                } label: {
                    Label("Start an Inspection", systemImage: "checklist")
                }
                .buttonStyle(PrimaryButtonStyle())
            }
        }
        .navigationDestination(isPresented: Binding(
            get: { !path.isEmpty },
            set: { if !$0 { path.removeAll() } }
        )) {
            if let id = path.last {
                MaintenanceTicketView(reportId: id, onChanged: { Task { await load() } })
            }
        }
        .sheet(isPresented: $inspecting) {
            MaintenanceInspectionView(defaults: list?.defaults) { detail in
                Task {
                    await load()
                    if !detail.defects.isEmpty { path = [detail.report.id] }
                }
            }
            .sheetChrome()
        }
        .task(id: filter) { await load() }
        .refreshable { await load() }
    }

    private var hero: some View {
        HStack(spacing: 10) {
            StatTile(value: list?.counts.active, label: "Open", color: Brand.navy, symbol: "wrench.adjustable.fill")
            StatTile(value: list?.counts.awaitingCheck, label: "Your check", color: Brand.linkBlue, symbol: "hand.raised.fill")
            StatTile(value: list?.counts.outOfService, label: "Out of service", color: Brand.danger, symbol: "xmark.octagon.fill")
        }
    }

    private func load() async {
        guard let api = model.api else { return }
        errorMessage = nil
        do {
            list = try await api.get("/api/maintenance/reports", query: ["status": filter.rawValue])
        } catch {
            errorMessage = model.handle(error)
        }
        loading = false
    }
}

private struct StatTile: View {
    let value: Int?
    let label: String
    let color: Color
    let symbol: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Image(systemName: symbol).font(.system(size: 14, weight: .bold)).foregroundColor(color)
            Text(value.map { "\($0)" } ?? "–")
                .font(.system(size: 26, weight: .heavy, design: .rounded))
                .foregroundColor((value ?? 0) > 0 ? color : Brand.muted)
            Text(label.uppercased())
                .font(.system(size: 9, weight: .bold))
                .tracking(0.6)
                .foregroundColor(Brand.muted)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .cardSurface()
    }
}

/// One ticket in the list.
struct MaintenanceTicketRow: View {
    let report: MaintenanceSummary

    var body: some View {
        HStack(spacing: 12) {
            ZStack {
                if let photo = report.coverPhotoId {
                    MaintenancePhoto(photoId: photo)
                } else {
                    report.state.color.opacity(0.12)
                    Image(systemName: report.state.symbol).font(.title3).foregroundColor(report.state.color)
                }
            }
            .frame(width: 58, height: 58)
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(alignment: .bottomTrailing) {
                if report.oosCount > 0 && report.active {
                    Image(systemName: "xmark.octagon.fill")
                        .font(.system(size: 14, weight: .bold))
                        .foregroundColor(.white)
                        .padding(3)
                        .background(Brand.danger)
                        .clipShape(Circle())
                        .offset(x: 4, y: 4)
                }
            }

            VStack(alignment: .leading, spacing: 3) {
                HStack {
                    Text(report.number)
                        .font(.system(.subheadline, design: .monospaced).weight(.bold))
                        .foregroundColor(Brand.navy)
                    Spacer()
                    StatusPill(text: report.statusLabel, color: report.state.color)
                }
                Text(report.unitsLine)
                    .font(.footnote.weight(.semibold))
                    .foregroundColor(Brand.ink)
                    .lineLimit(1)
                HStack(spacing: 6) {
                    Text("\(report.inspectionTypeLabel) · \(Format.shortDateTime(report.inspectedAt))")
                    if report.defectCount > 0 {
                        Text("· \(report.defectCount - report.openCount)/\(report.defectCount) fixed")
                    }
                }
                .font(.caption)
                .foregroundColor(Brand.muted)
                .lineLimit(1)
                if report.defectCount > 0 {
                    RepairProgressBar(done: report.defectCount - report.openCount, total: report.defectCount, color: report.state.color)
                        .padding(.top, 2)
                }
            }
        }
        .padding(12)
        .cardSurface()
    }
}

struct RepairProgressBar: View {
    let done: Int
    let total: Int
    var color: Color = Brand.ok

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule().fill(Brand.line)
                Capsule()
                    .fill(done == total ? Brand.ok : color)
                    .frame(width: total == 0 ? 0 : geo.size.width * CGFloat(done) / CGFloat(total))
            }
        }
        .frame(height: 5)
        .accessibilityLabel("\(done) of \(total) fixed")
    }
}
