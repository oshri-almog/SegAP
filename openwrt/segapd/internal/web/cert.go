package web

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/oshri-almog/SegAP/openwrt/segapd/internal/linux/platform"
)

// The certificate and its key are one file, so that a power cut can't part them.
func certFile(etcDir string) string { return filepath.Join(etcDir, "tls", "webui.pem") }

// Fingerprint is the SHA-256 fingerprint of the GUI's certificate, as browsers show it. The certificate is made at the
// server's first start.
func Fingerprint(etcDir string) (string, error) {
	c, err := loadCert(etcDir)
	if errors.Is(err, os.ErrNotExist) {
		return "", errors.New("the web page has no certificate yet: SegAP makes it when it first runs")
	}
	if err != nil {
		return "", err
	}
	return fingerprint(c), nil
}

func fingerprint(c *tls.Certificate) string {
	sum := sha256.Sum256(c.Certificate[0])
	var b strings.Builder
	for i, x := range sum {
		if i > 0 {
			b.WriteByte(':')
		}
		fmt.Fprintf(&b, "%02X", x)
	}
	return b.String()
}

func loadCert(etcDir string) (*tls.Certificate, error) {
	data, err := platform.ReadPlain(certFile(etcDir))
	if err != nil {
		return nil, err
	}
	c, err := tls.X509KeyPair(data, data)
	if err != nil {
		return nil, errDamaged
	}
	return &c, nil
}

var errDamaged = errors.New("the web page's certificate can't be read")

// certificate loads the certificate, or makes it: once, as people compare its fingerprint and browsers remember it. It
// stays when the device's name or addresses change. addrs are asked for only then.
func certificate(etcDir, host string, addrs func() []netip.Addr) (*tls.Certificate, string, error) {
	c, err := loadCert(etcDir)
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, errDamaged) {
		if err = makeCert(etcDir, host, addrs()); err == nil {
			c, err = loadCert(etcDir)
		}
	}
	if err != nil {
		return nil, "", fmt.Errorf("the certificate: %w", err)
	}
	return c, fingerprint(c), nil
}

func makeCert(etcDir, host string, addrs []netip.Addr) error {
	dir := filepath.Dir(certFile(etcDir))
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if fi, err := os.Lstat(dir); err != nil || !fi.IsDir() {
		return fmt.Errorf("%s isn't a folder", dir)
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return err
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 120))
	if err != nil {
		return err
	}
	t := &x509.Certificate{
		SerialNumber: serial.Add(serial, big.NewInt(1)),
		Subject:      pkix.Name{CommonName: "SegAP", Organization: []string{"SegAP (made on this device)"}},
		// Fixed dates: a Raspberry Pi has no clock at its first start.
		NotBefore: time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC), NotAfter: time.Date(2049, 12, 31, 0, 0, 0, 0, time.UTC),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}, BasicConstraintsValid: true,
	}
	if h := strings.ToLower(host); validHost(h) {
		t.DNSNames = []string{h, h + ".local"}
	}
	for _, a := range addrs {
		t.IPAddresses = append(t.IPAddresses, a.AsSlice())
	}
	der, err := x509.CreateCertificate(rand.Reader, t, t, &key.PublicKey, key)
	if err != nil {
		return err
	}
	k, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return err
	}
	text := append(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: k})...)
	return writePrivate(certFile(etcDir), text)
}
