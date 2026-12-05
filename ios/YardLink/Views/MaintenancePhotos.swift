import PhotosUI
import SwiftUI
import UIKit

/// A row of photos with Camera and Library buttons. Each photo starts
/// uploading the moment it is added and shows whether it made it.
struct MaintenancePhotoStrip: View {
    @EnvironmentObject private var model: AppModel
    @Binding var photos: [DraftPhoto]
    @ObservedObject var uploader: PhotoUploader
    var limit = 12
    var prompt = "Add photos of the damage"

    @State private var showingCamera = false
    @State private var libraryItems: [PhotosPickerItem] = []
    @State private var viewing: DraftPhoto?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if photos.isEmpty {
                Text(prompt).font(.footnote).foregroundColor(Brand.muted)
            }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 10) {
                    ForEach(photos) { photo in
                        thumb(photo)
                    }
                    if photos.count < limit {
                        addButton(symbol: "camera.fill", title: "Camera") { showingCamera = true }
                        PhotosPicker(
                            selection: $libraryItems,
                            maxSelectionCount: max(1, limit - photos.count),
                            matching: .images
                        ) {
                            addTile(symbol: "photo.on.rectangle", title: "Library")
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.vertical, 2)
            }
            if uploader.hasFailures {
                Button {
                    uploader.retryFailed(api: model.api)
                } label: {
                    Label("Some photos didn't upload. Try again", systemImage: "arrow.clockwise")
                        .font(.footnote.weight(.semibold))
                        .foregroundColor(Brand.danger)
                }
            }
        }
        .fullScreenCover(isPresented: $showingCamera) {
            CameraCapture { image in add(image) }
                .ignoresSafeArea()
        }
        .onChange(of: libraryItems) { items in
            guard !items.isEmpty else { return }
            Task {
                for item in items {
                    if let data = try? await item.loadTransferable(type: Data.self), let image = UIImage(data: data) {
                        add(image)
                    }
                }
                libraryItems = []
            }
        }
        .fullScreenCover(item: $viewing) { photo in
            PhotoViewer(image: photo.image) { viewing = nil }
        }
    }

    private func add(_ image: UIImage) {
        guard photos.count < limit else { return }
        let photo = DraftPhoto(image: image)
        photos.append(photo)
        uploader.start(photo, api: model.api)
    }

    private func thumb(_ photo: DraftPhoto) -> some View {
        ZStack(alignment: .topTrailing) {
            Button { viewing = photo } label: {
                Image(uiImage: photo.image)
                    .resizable()
                    .scaledToFill()
                    .frame(width: 84, height: 84)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(alignment: .bottomLeading) { uploadBadge(photo).padding(5) }
                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Brand.line))
            }
            .buttonStyle(.plain)

            Button {
                photos.removeAll { $0.id == photo.id }
                uploader.forget(photo)
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .heavy))
                    .foregroundColor(.white)
                    .frame(width: 22, height: 22)
                    .background(Brand.navy.opacity(0.85))
                    .clipShape(Circle())
            }
            .padding(4)
            .accessibilityLabel("Remove photo")
        }
    }

    @ViewBuilder
    private func uploadBadge(_ photo: DraftPhoto) -> some View {
        switch uploader.state(photo) {
        case .uploading?:
            ProgressView().scaleEffect(0.7).frame(width: 22, height: 22).background(.ultraThinMaterial).clipShape(Circle())
        case .done?:
            Image(systemName: "checkmark.icloud.fill").font(.system(size: 12, weight: .bold)).foregroundColor(.white)
                .frame(width: 22, height: 22).background(Brand.ok).clipShape(Circle())
        case .failed?:
            Image(systemName: "exclamationmark.icloud.fill").font(.system(size: 12, weight: .bold)).foregroundColor(.white)
                .frame(width: 22, height: 22).background(Brand.danger).clipShape(Circle())
        case nil:
            EmptyView()
        }
    }

    private func addButton(symbol: String, title: String, action: @escaping () -> Void) -> some View {
        Button(action: action) { addTile(symbol: symbol, title: title) }
            .buttonStyle(.plain)
    }

    private func addTile(symbol: String, title: String) -> some View {
        VStack(spacing: 6) {
            Image(systemName: symbol).font(.system(size: 20, weight: .semibold))
            Text(title).font(.caption2.weight(.bold))
        }
        .foregroundColor(Brand.linkBlue)
        .frame(width: 84, height: 84)
        .background(Brand.skyWash)
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(Brand.linkBlue.opacity(0.35), style: StrokeStyle(lineWidth: 1.5, dash: [5, 4]))
        )
    }
}

/// Saved photos in a horizontal row; tap one to see it full screen.
struct ServerPhotoRow: View {
    let photoIds: [String]
    var size: CGFloat = 92

    @State private var viewing: ViewingPhoto?

    private struct ViewingPhoto: Identifiable {
        let id: String
        let ids: [String]
    }

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(photoIds, id: \.self) { id in
                    Button { viewing = ViewingPhoto(id: id, ids: photoIds) } label: {
                        MaintenancePhoto(photoId: id)
                            .frame(width: size, height: size)
                            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Brand.line))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Photo")
                }
            }
        }
        .fullScreenCover(item: $viewing) { item in
            ServerPhotoViewer(ids: item.ids, start: item.id) { viewing = nil }
        }
    }
}

/// One photo, full screen, pinch to zoom.
struct PhotoViewer: View {
    let image: UIImage
    let onClose: () -> Void

    @State private var scale: CGFloat = 1

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Color.black.ignoresSafeArea()
            Image(uiImage: image)
                .resizable()
                .scaledToFit()
                .scaleEffect(scale)
                .gesture(MagnificationGesture().onChanged { scale = max(1, min(5, $0)) }.onEnded { _ in
                    withAnimation(.spring()) { if scale < 1.2 { scale = 1 } }
                })
                .onTapGesture(count: 2) { withAnimation(.spring()) { scale = scale > 1 ? 1 : 2.5 } }
            closeButton(onClose)
        }
    }
}

/// Saved photos, full screen, swipe between them.
struct ServerPhotoViewer: View {
    @EnvironmentObject private var model: AppModel
    let ids: [String]
    let start: String
    let onClose: () -> Void

    @State private var current: String = ""

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Color.black.ignoresSafeArea()
            TabView(selection: $current) {
                ForEach(ids, id: \.self) { id in
                    MaintenancePhotoFull(photoId: id).tag(id)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: ids.count > 1 ? .always : .never))
            closeButton(onClose)
        }
        .onAppear { current = start }
    }
}

private struct MaintenancePhotoFull: View {
    @EnvironmentObject private var model: AppModel
    let photoId: String
    @State private var image: UIImage?

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image).resizable().scaledToFit()
            } else {
                ProgressView().tint(.white)
            }
        }
        .task(id: photoId) {
            guard image == nil, let api = model.api else { return }
            if let data = try? await api.data(MaintenanceAPI.photoPath(photoId)) { image = UIImage(data: data) }
        }
    }
}

private func closeButton(_ action: @escaping () -> Void) -> some View {
    Button(action: action) {
        Image(systemName: "xmark")
            .font(.system(size: 16, weight: .bold))
            .foregroundColor(.white)
            .frame(width: 44, height: 44)
            .background(Color.white.opacity(0.15))
            .clipShape(Circle())
    }
    .padding(16)
    .accessibilityLabel("Close")
}
