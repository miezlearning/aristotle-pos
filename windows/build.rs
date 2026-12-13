fn main() {
    if std::env::var_os("CARGO_CFG_WINDOWS").is_some() {
        let mut res = winresource::WindowsResource::new();
        res.set_icon("app.ico");
        res.set("ProductName", "Aristotle POS");
        res.set("FileDescription", "Aristotle POS - Kasir UMKM Pintar");
        res.set("CompanyName", "Aristotle POS");
        if let Err(err) = res.compile() {
            println!("cargo:warning=Failed to embed Windows resources: {err}");
        }
    }
}
