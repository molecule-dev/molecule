package uploads_test

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/uploads"
)

type uploadReader struct {
	io.Reader
	closed bool
}

func (r *uploadReader) Close() error {
	r.closed = true
	return nil
}

type failedUploadReader struct{}

var errUploadRead = errors.New("fixture read failed")

func (failedUploadReader) Read([]byte) (int, error) { return 0, errUploadRead }

func TestSendUploadHTTP(t *testing.T) {
	const body = "go-bytes"
	size := int64(len(body))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		options := uploads.SendOptions{MIMEType: request.URL.Query().Get("type"), Inline: true, Size: &size}
		if request.URL.Path == "/go-download" {
			options.Filename = "go-ñ\r\n\"\\%" + strings.Repeat("x", 230)
		}
		stream := &uploadReader{Reader: strings.NewReader(body)}
		if err := uploads.SendUpload(w, stream, options); err != nil || !stream.closed {
			t.Errorf("send uploaded file or close its stream: %v", err)
		}
	}))
	t.Cleanup(server.Close)

	for _, tc := range []struct{ path, media, disposition string }{
		{"/go-download?type=text%2Fhtml", "application/octet-stream", "attachment"},
		{"/go-file?type=image%2Fsvg%2Bxml", "application/octet-stream", "attachment"},
		{"/go-file?type=application%2Fpdf", "application/octet-stream", "attachment"},
		{"/go-file?type=Image%2FPNG%3Bfoo%3Dbar", "image/png", "inline"},
		{"/go-file?type=audio%2Fx-opus", "audio/x-opus", "inline"},
		{"/go-file?type=video%2Fmp4", "video/mp4", "inline"},
	} {
		t.Run(tc.path, func(t *testing.T) {
			request, err := http.NewRequestWithContext(t.Context(), http.MethodGet, server.URL+tc.path, nil)
			if err != nil {
				t.Fatal(err)
			}
			response, err := server.Client().Do(request)
			if err != nil {
				t.Fatal(err)
			}
			defer response.Body.Close()
			payload, err := io.ReadAll(response.Body)
			if err != nil || string(payload) != body || response.ContentLength != size || response.StatusCode != http.StatusOK {
				t.Fatal("stream bytes, length, or success status changed")
			}
			headers := response.Header
			disposition := headers.Get("Content-Disposition")
			if headers.Get("Content-Type") != tc.media || !strings.HasPrefix(disposition, tc.disposition) ||
				headers.Get("X-Content-Type-Options") != "nosniff" || headers.Get("Content-Security-Policy") != "sandbox; default-src 'none'" {
				t.Fatal("download missed its declared type, disposition, or browser safeguards")
			}
			if strings.HasPrefix(tc.path, "/go-download") {
				_, encoded, ok := strings.Cut(disposition, "; filename*=UTF-8''")
				if !ok || strings.ContainsAny(disposition, "\r\n") || !strings.HasPrefix(disposition, `attachment; filename="go-______`) ||
					encoded != "go-%C3%B1%0D%0A%22%5C%25"+strings.Repeat("x", 191) {
					t.Fatal("attachment filename escaped its header or exceeded its size limit")
				}
			}
		})
	}
}

func TestSendUploadClosesFailedStream(t *testing.T) {
	stream := &uploadReader{Reader: failedUploadReader{}}
	if err := uploads.SendUpload(httptest.NewRecorder(), stream, uploads.SendOptions{}); !errors.Is(err, errUploadRead) || !stream.closed {
		t.Fatalf("read failure or stream closure lost: %v", err)
	}
}
