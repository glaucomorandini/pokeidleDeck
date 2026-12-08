//! WebKitGTK guarda os dados de cada conta no diretório do seu UUID.
use crate::{
    accounts, deck,
    page::{self, Page},
};
use gtk::prelude::*;
use std::{io::ErrorKind, path::PathBuf, time::Duration};
use tauri::{AppHandle, Manager, Rect, Runtime, Webview, WebviewBuilder};
use tokio::sync::oneshot;
use uuid::Uuid;
use webkit2gtk::WebViewExt;

pub fn store_dir(app: &AppHandle, id: Uuid) -> PathBuf {
    deck::data_dir(app)
        .join("profiles")
        .join(id.simple().to_string())
}

pub fn prepare<R: Runtime>(
    app: &AppHandle,
    builder: WebviewBuilder<R>,
    store: Option<Uuid>,
    _: Page,
) -> WebviewBuilder<R> {
    match store {
        Some(id) => builder.data_directory(store_dir(app, id)),
        None => builder.incognito(true),
    }
}

// O Tauri cria os filhos em uma GtkBox vertical. O GtkLayout põe a página do deck
// no fundo e as páginas do jogo nas coordenadas dos cabeçalhos, inclusive no Wayland.
pub fn attach_to_deck(view: &Webview) -> tauri::Result<()> {
    let app = view.app_handle().clone();
    view.with_webview(move |platform| {
        let widget = platform.inner();
        let parent = widget.parent().unwrap().downcast::<gtk::Box>().unwrap();
        let layout = parent
            .children()
            .into_iter()
            .find_map(|w| w.downcast::<gtk::Layout>().ok())
            .unwrap_or_else(|| {
                let layout = gtk::Layout::new(None::<&gtk::Adjustment>, None::<&gtk::Adjustment>);
                parent.pack_start(&layout, true, true, 0);
                layout.connect_size_allocate(move |_, allocation| {
                    let size = tauri::LogicalSize::new(
                        allocation.width() as f64,
                        allocation.height() as f64,
                    );
                    let deck = app.state::<deck::Deck>();
                    let mut previous = deck.content_size.lock().unwrap();
                    if *previous != Some(size) {
                        *previous = Some(size);
                        let app = app.clone();
                        gtk::glib::idle_add_local_once(move || deck::refresh(&app));
                    }
                });
                layout.show();
                layout
            });
        parent.remove(&widget);
        layout.put(&widget, 0, 0);
        widget.show();
    })
}

pub fn set_bounds(view: &Webview, bounds: Rect) {
    let _ = view.with_webview(move |platform| {
        let widget = platform.inner();
        let Some(layout) = widget
            .parent()
            .and_then(|w| w.downcast::<gtk::Layout>().ok())
        else {
            return;
        };
        let scale = f64::from(widget.scale_factor());
        let position = bounds.position.to_logical::<i32>(scale);
        let size = bounds.size.to_logical::<i32>(scale);
        if layout.child_x(&widget) != position.x || layout.child_y(&widget) != position.y {
            layout.move_(&widget, position.x, position.y);
        }
        widget.set_size_request(size.width, size.height);
        // O pedido de tamanho sozinho nem sempre chega à página: o GtkLayout só refaz o tamanho dos filhos quando
        // ele mesmo é realocado, e a página ficava com o tamanho do layout anterior (por cima das outras). Então o
        // tamanho vai direto, como o próprio GtkLayout faria. A página escondida recebe ao aparecer (`deck::refresh`
        // mostra antes de pôr no lugar).
        if widget.is_visible() {
            let _ = widget.preferred_size();
            widget.size_allocate(&gtk::Allocation::new(position.x, position.y, size.width, size.height));
        }
    });
}

pub fn attach(_: &Webview, _: Page) {}
pub fn close_page(_: &Webview) {}

pub fn set_page_muted(view: &Webview, muted: bool) {
    let _ = view.with_webview(move |p| p.inner().set_is_muted(muted));
}

pub async fn call_async(view: &Webview, script: &str, timeout: Duration) -> Result<String, String> {
    let body = page::async_body(script);
    let (tx, rx) = oneshot::channel();
    view.with_webview(move |p| {
        p.inner().call_async_javascript_function(
            &body,
            None,
            None,
            None,
            None::<&webkit2gtk::gio::Cancellable>,
            move |result| {
                let _ = tx.send(result.map(|v| v.to_string()).map_err(|e| e.to_string()));
            },
        );
    })
    .map_err(|e| e.to_string())?;
    tokio::time::timeout(timeout, rx)
        .await
        .map_err(|_| "WebKitGTK: tempo esgotado")?
        .map_err(|_| "WebKitGTK: página fechada")?
}

pub async fn cookies(
    app: &AppHandle,
    store: Uuid,
    domain: &str,
) -> Result<Vec<(String, String)>, String> {
    let page = app
        .get_webview(&accounts::label(&store))
        .ok_or("página fechada")?;
    let url = format!("https://{domain}/")
        .parse()
        .map_err(|_| "domínio inválido")?;
    let cookies = page.cookies_for_url(url).map_err(|e| e.to_string())?;
    Ok(cookies
        .into_iter()
        .map(|c| (c.name().to_owned(), c.value().to_owned()))
        .collect())
}

// O encerramento dos processos de rede é assíncrono. pending_delete garante que a
// pasta seja apagada no próximo início, antes de qualquer reuso.
pub async fn remove_data_store(app: &AppHandle, id: Uuid) -> Result<(), String> {
    match std::fs::remove_dir_all(store_dir(app, id)) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}
