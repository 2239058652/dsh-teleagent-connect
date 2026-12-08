//! TeleAgent 本地 TLS 指纹对齐代理（学习研究用）。
//!
//! ## 为什么存在
//!
//! Node.js 的 TLS 握手（JA3/JA4）与任何官方客户端都不同，且 JS 无法伪造
//! 握手层。本进程作为本地透明层插入插件与上游之间：
//!
//! ```text
//! dsh / 插件 shim (Node)
//!    ↓ 明文 HTTP（保留全部 x-* 签名头，不改一字节）
//! 本代理 (127.0.0.1:45678)
//!    ↓ rama + BoringSSL，按浏览器 profile 重放 TLS 握手 + HTTP 头序
//! agent.teleai.com.cn
//! ```
//!
//! 浏览器 profile 来自 rama 内嵌数据库（`ua-embed-profiles`），请求的
//! `User-Agent` 头决定选哪个 profile（可以是描述性的假 UA，如
//! `chrome windows`），与 rama 官方示例
//! `http_mitm_proxy_emulate_boring.rs` 同一机制。
//!
//! ## 与官方示例的差异
//!
//! - 无 MITM：入口是**明文 HTTP**（loopback 上，无需生成/信任 CA），
//!   出口才是仿指纹连接；出口证书校验**保持开启**（我们不是中间人）。
//! - 无 CONNECT 隧道：插件只会发普通 POST，直接改写 authority 转发。
//! - SSE 流式响应原样回传（响应体用 streaming body 转发，不缓冲）。
//!
//! ## 环境变量
//!
//! - `LISTEN_ADDR`（默认 `127.0.0.1:45678`）
//! - `UPSTREAM_AUTHORITY`（默认 `agent.teleai.com.cn`）
//! - `EMULATE_USER_AGENT`（默认 `chrome windows`；决定选哪个浏览器 profile）
//!
//! ## 运行
//!
//! ```sh
//! cargo run --release
//! ```

#![expect(
    clippy::expect_used,
    reason = "example/test/bench: panic-on-error and print-for-output are the standard patterns for demos and harnesses"
)]

use rama::{
    Layer, Service,
    error::{BoxError, ErrorContext},
    extensions::{Extension, ExtensionsRef},
    graceful::{Scope, WeakScope},
    http::{
        Body, BodyLimitLayer, HeaderName, HeaderValue, Request, Response, StatusCode,
        client::EasyHttpWebClient,
        layer::{
            map_response_body::MapResponseBodyLayer,
            remove_header::{RemoveRequestHeaderLayer, RemoveResponseHeaderLayer},
            trace::TraceLayer,
        },
        server::HttpServer,
    },
    layer::{AddInputExtensionLayer, ConsumeErrLayer},
    net::uri::Uri,
    service::{BoxService, service_fn},
    tcp::server::TcpListener,
    telemetry::tracing::{
        self,
        level_filters::LevelFilter,
        subscriber::{EnvFilter, fmt, layer::SubscriberExt, util::SubscriberInitExt},
    },
    tls::boring::client::profile::compiler::ConnectionProfileCompiler,
    tls::client::TlsClientConfig,
    ua::{
        layer::emulate::{
            ProfileEmulateHttpConnectModifier, ProfileEmulateHttpRequestModifierLayer,
            ProfileEmulateLayer, ProfileSelectFallback, SelectedUserAgentProfile,
        },
        profile::selection::database::UserAgentDatabase,
    },
    utils::octets::mib,
};

use std::sync::Arc;

type EmulatingClient = BoxService<Request, Response, BoxError>;

/// 上游 authority：请求将被改写到这里（路径与查询串保持不变）。
const DEFAULT_UPSTREAM_AUTHORITY: &str = "agent.teleai.com.cn";

/// 响应头：报告本次实际选中的 profile UA，便于自检。
const EMULATED_USER_AGENT: HeaderName = HeaderName::from_static("x-emulated-user-agent");

/// rama 的 HeaderName 不提供 USER_AGENT/HOST 常量（0.5.0 实测），自行定义。
const HDR_USER_AGENT: HeaderName = HeaderName::from_static("user-agent");
const HDR_HOST: HeaderName = HeaderName::from_static("host");

/// 在响应上附带本次选中的 profile UA（自检用）。
#[derive(Debug, Clone)]
struct ReportSelectedProfile<S>(S);

impl<S> Service<Request> for ReportSelectedProfile<S>
where
    S: Service<Request, Output = Response>,
{
    type Output = Response;
    type Error = S::Error;

    async fn serve(&self, req: Request) -> Result<Response, Self::Error> {
        let selected = req
            .extensions()
            .get_ref::<SelectedUserAgentProfile>()
            .and_then(|selected| selected.user_agent_header.as_deref())
            .and_then(|ua| HeaderValue::from_str(ua).ok());
        let mut resp = self.0.serve(req).await?;
        if let Some(ua) = selected {
            resp.headers_mut().insert(EMULATED_USER_AGENT, ua);
        }
        Ok(resp)
    }
}

#[derive(Debug, Clone, Extension)]
struct State {
    client: EmulatingClient,
    upstream_authority: Arc<str>,
    /// 每条请求注入的 UA 头：profile 由它选择
    emulate_user_agent: Arc<str>,
}

#[tokio::main]
async fn main() -> Result<(), BoxError> {
    tracing::subscriber::registry()
        .with(fmt::layer())
        .with(
            EnvFilter::builder()
                .with_default_directive(LevelFilter::INFO.into())
                .from_env_lossy(),
        )
        .init();

    let listen_addr =
        std::env::var("LISTEN_ADDR").unwrap_or_else(|_| "127.0.0.1:45678".to_string());
    let upstream_authority: Arc<str> = std::env::var("UPSTREAM_AUTHORITY")
        .unwrap_or_else(|_| DEFAULT_UPSTREAM_AUTHORITY.to_string())
        .into();
    let emulate_user_agent: Arc<str> =
        std::env::var("EMULATE_USER_AGENT").unwrap_or_else(|_| "chrome windows".to_string()).into();

    let scope = Scope::new().with_default_signal();
    let weak_scope = scope.clone_weak();

    let database =
        Arc::new(UserAgentDatabase::try_embedded().context("load embedded user-agent database")?);
    let state = State {
        client: new_emulating_client(database, weak_scope.clone()),
        upstream_authority,
        emulate_user_agent,
    };

    scope.spawn_task(async move {
        let tcp_service = TcpListener::build(weak_scope.clone())
            .bind_address(listen_addr.clone())
            .await
            .expect("bind tcp listener");

        let http_service = HttpServer::auto(weak_scope.clone()).service(Arc::new(
            (
                TraceLayer::new_for_http(),
                ConsumeErrLayer::default(),
            )
                .into_layer(
                    (
                        AddInputExtensionLayer::new(state),
                        BodyLimitLayer::symmetric(mib(64)),
                    )
                        .into_layer(new_forward_service()),
                ),
        ));

        println!("teleagent-tls-proxy listening on {listen_addr}");
        tcp_service.serve(http_service).await;
    });

    scope.join().await.context("graceful shutdown")?;

    Ok(())
}

fn new_forward_service() -> impl Service<Request, Output = Response, Error = std::convert::Infallible> + Clone {
    Arc::new(
        (
            RemoveRequestHeaderLayer::hop_by_hop(),
            MapResponseBodyLayer::new_boxed_streaming_body(),
            TraceLayer::new_for_http(),
            RemoveResponseHeaderLayer::hop_by_hop(),
        )
            .into_layer(service_fn(forward)),
    )
}

/// 改写 authority + 注入 UA，交给模拟客户端：浏览器 profile 在连接器层生效。
async fn forward(req: Request) -> Result<Response, std::convert::Infallible> {
    let Some(state) = req.extensions().get_ref::<State>().cloned() else {
        return Ok(error_response(StatusCode::INTERNAL_SERVER_ERROR));
    };

    let mut req = req;

    // 注入 UA：ProfileEmulateLayer 的 auto-detect 用它选 profile
    if let Ok(value) = HeaderValue::from_str(&state.emulate_user_agent) {
        req.headers_mut().insert(HDR_USER_AGENT, value);
    }

    // 改写 URI：origin-form（shim 发来的 Host 是 127.0.0.1）→ 上游 authority。
    // ⚠ rama 0.5.0 的 Uri 是自研类型（rama-net::uri::Uri），没有 http crate 的
    //   path_and_query()，所以用字符串重组：提取 path+query 后拼完整绝对 URI。
    //   路径与查询串原样保留（签名只覆盖请求体，与 URI 无关）。
    let (mut parts, body) = req.into_parts();
    let uri_str = parts.uri.to_string();
    let path_and_query = if uri_str.starts_with('/') {
        uri_str
    } else if let Some(scheme_end) = uri_str.find("://") {
        let rest = &uri_str[scheme_end + 3..];
        match rest.find('/') {
            Some(i) => rest[i..].to_string(),
            None => "/".to_string(),
        }
    } else if uri_str.is_empty() {
        "/".to_string()
    } else {
        format!("/{uri_str}")
    };
    let new_uri_str = format!("https://{}{}", state.upstream_authority, path_and_query);
    parts.uri = match new_uri_str.parse::<Uri>() {
        Ok(uri) => uri,
        Err(err) => {
            tracing::error!("uri rewrite failed: {err:?}");
            return Ok(error_response(StatusCode::INTERNAL_SERVER_ERROR));
        }
    };
    if let Ok(value) = HeaderValue::from_str(&state.upstream_authority) {
        parts.headers.insert(HDR_HOST, value);
    }

    match state.client.serve(Request::from_parts(parts, body)).await {
        Ok(resp) => Ok(resp),
        Err(err) => {
            tracing::error!("emulated egress request failed: {err:?}");
            Ok(error_response(StatusCode::BAD_GATEWAY))
        }
    }
}

fn error_response(status: StatusCode) -> Response {
    let mut resp = Response::new(Body::empty());
    *resp.status_mut() = status;
    resp
}

/// 模拟客户端：BoringSSL + 内嵌浏览器 profile（TLS ClientHello + HTTP/2 设置
/// + 请求头序全部来自 profile），照抄 rama 官方示例的构造。
fn new_emulating_client(database: Arc<UserAgentDatabase>, scope: WeakScope) -> EmulatingClient {
    // 出口是真实上游，证书校验保持默认开启（官方 MITM 示例因自签 CA 关闭）。
    let tls_config = TlsClientConfig::new();
    let client = EasyHttpWebClient::connector_builder(scope)
        .with_default_tcp_connector()
        .with_default_dns_connector()
        .without_proxy_support()
        .with_tls_support_using_boringssl(tls_config.clone())
        .map_connector(|connector| {
            ProfileEmulateHttpConnectModifier::new(connector)
                .with_connection_compiler(ConnectionProfileCompiler::new(tls_config))
        })
        .with_default_http_connector()
        // 在连接池化之前擦除深层的模拟连接器类型
        .map_connector(|connector| connector.boxed())
        .with_default_connection_pool()
        .build_client()
        // profile 头（UA / sec-ch-* / accept 等）按所选 profile 即时注入
        .with_jit_layer(ProfileEmulateHttpRequestModifierLayer);

    // profile 由请求的 User-Agent 选择（auto-detect）；无匹配时回退到同客户端默认
    ProfileEmulateLayer::new(database)
        .with_try_auto_detect_user_agent(true)
        .with_select_fallback(ProfileSelectFallback::SameClient)
        .into_layer(ReportSelectedProfile(client))
        .boxed()
}
