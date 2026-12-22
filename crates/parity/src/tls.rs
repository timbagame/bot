//! A certificate authority that lives for one run and signs the hosts that are fixed in the bot.

use std::path::Path;
use std::sync::Arc;

use anyhow::{Context, Result};
use rcgen::{BasicConstraints, CertificateParams, DnType, IsCa, Issuer, KeyPair};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use tokio_rustls::TlsAcceptor;

use crate::fakes::TLS_HOSTS;

pub struct Authority {
    pub certificate_pem: String,
    pub acceptor: TlsAcceptor,
}

/// Valid for every date that a scenario can reach.
fn always(params: &mut CertificateParams) {
    params.not_before = rcgen::date_time_ymd(2000, 1, 1);
    params.not_after = rcgen::date_time_ymd(2099, 1, 1);
}

impl Authority {
    pub fn create() -> Result<Self> {
        let mut params = CertificateParams::new(Vec::new())?;
        params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        params.distinguished_name.push(DnType::CommonName, "Parity throwaway authority");
        always(&mut params);
        let authority_key = KeyPair::generate()?;
        let authority = params.self_signed(&authority_key)?;
        let certificate_pem = authority.pem();
        let issuer = Issuer::new(params, authority_key);

        let hosts: Vec<String> = TLS_HOSTS.iter().map(|(host, _)| (*host).to_owned()).collect();
        let mut leaf = CertificateParams::new(hosts)?;
        always(&mut leaf);
        let leaf_key = KeyPair::generate()?;
        let leaf = leaf.signed_by(&leaf_key, &issuer)?;
        let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(leaf_key.serialize_der()));
        let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        let config = rustls::ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()?
            .with_no_client_auth()
            .with_single_cert(vec![CertificateDer::from(leaf.der().to_vec())], key)
            .context("server certificate")?;
        Ok(Self { certificate_pem, acceptor: TlsAcceptor::from(Arc::new(config)) })
    }

    pub fn write(&self, path: &Path) -> Result<()> {
        std::fs::write(path, &self.certificate_pem).with_context(|| format!("write {}", path.display()))
    }
}
