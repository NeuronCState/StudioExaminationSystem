use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

#[tauri::command]
fn open_exam_window(app: AppHandle, url: String) -> Result<(), String> {
    let parsed: tauri::Url = url.parse().map_err(|_| "监考端地址格式不正确".to_string())?;

    if let Some(window) = app.get_webview_window("exam") {
        window.close().map_err(|error| error.to_string())?;
    }

    WebviewWindowBuilder::new(&app, "exam", WebviewUrl::External(parsed))
        .title("工作室入学考试")
        .inner_size(1280.0, 820.0)
        .min_inner_size(960.0, 640.0)
        .resizable(true)
        .focused(true)
        .build()
        .map_err(|error| error.to_string())?;

    Ok(())
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![open_exam_window])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
