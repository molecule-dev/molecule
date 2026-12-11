package ses

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/mail"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/molecule-dev/molecule/go/core/emails"
)

type normalizedMail struct {
	From, ReplyTo, Subject string
	Parts                  []mimeEntry
}

type mimeEntry struct {
	Type, Parent, Disposition, ID, Filename, Content string
}

func TestPublishedSESMail(t *testing.T) {
	dir := os.Getenv("MOLECULE_TEST_SES_NODE_DIR")
	if dir == "" {
		t.Skip("requires the published SES transport")
	}
	if !filepath.IsAbs(dir) {
		t.Fatal("use an absolute SES reference path")
	}
	for _, fixture := range []struct {
		name  string
		parts int
	}{{"inline-and-regular", 4}, {"attachment-only", 1}, {"attachments-only", 2}} {
		t.Run(fixture.name, func(t *testing.T) { verifyPublishedSESMail(t, dir, fixture.name, fixture.parts) })
	}
}

func verifyPublishedSESMail(t *testing.T, dir, fixture string, expectedParts int) {
	t.Helper()
	type envelope struct {
		FromEmailAddress string
		Destination      struct{ ToAddresses []string }
		Content          struct{ Raw struct{ Data []byte } }
	}
	values := make(chan envelope, 2)
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v2/email/outbound-emails" ||
			!strings.Contains(r.Header.Get("Authorization"), "/us-west-2/ses/aws4_request") {
			t.Error("SES did not preserve the endpoint or AWS signing scope")
		}
		var request envelope
		if json.NewDecoder(r.Body).Decode(&request) != nil {
			t.Error("SES did not send a valid raw email request")
		}
		if calls.Add(1) <= 2 {
			values <- request
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"MessageId":"go-verified-ses"}`)
	}))
	defer server.Close()
	provider, err := Open(t.Context(), Config{Region: "us-west-2", Endpoint: server.URL,
		Credentials: credentials.NewStaticCredentialsProvider("go-fixture", "go-synthetic-aws", "")})
	if err != nil {
		t.Fatal("could not open the SES protocol fixture")
	}
	message := emails.Message{
		From: mail.Address{Name: "Go sender", Address: "go-from@example.test"}, ReplyTo: &mail.Address{Address: "go-reply@example.test"},
		To: []mail.Address{{Address: "go-to@example.test"}}, CC: []mail.Address{{Address: "go-cc@example.test"}},
		BCC: []mail.Address{{Address: "go-bcc@example.test"}}, Subject: "Go résumé",
		Text: "Go plain", HTML: `<p>Go image <img src="cid:go-logo" /></p>`,
		Attachments: []emails.Attachment{
			{Filename: "go-logo.png", Content: []byte("go-synthetic-image"), MIMEType: "image/png", ContentID: "go-logo"},
			{Filename: "go-file.txt", Content: []byte("go attachment"), MIMEType: "text/plain"},
		},
	}
	if fixture != "inline-and-regular" {
		message.Text, message.HTML = "", ""
		message.Attachments[0].ContentID = ""
		if fixture == "attachment-only" {
			message.Attachments = message.Attachments[1:]
		}
	}
	native, err := provider.SendMail(t.Context(), message)
	if err != nil {
		t.Fatal("Go SES email fixture did not send")
	}
	command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedSESProgram, fixture)
	command.Dir = dir
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "AWS_ACCESS_KEY_ID=go-fixture", "AWS_SECRET_ACCESS_KEY=go-synthetic-aws",
		"AWS_REGION=us-west-2", "AWS_EC2_METADATA_DISABLED=true",
		"GO_SES_ENDPOINT=" + server.URL}
	output, err := command.Output()
	var published emails.Result
	if err != nil || json.Unmarshal(output, &published) != nil || !reflect.DeepEqual(native, published) {
		t.Fatal("published SES delivery result disagreed with Go")
	}
	if calls.Load() != 2 {
		t.Fatal("expected two deliveries against the synthetic SES fixture")
	}
	first, second := <-values, <-values
	if !reflect.DeepEqual(first.Destination, second.Destination) || !reflect.DeepEqual(first.Destination.ToAddresses, native.Accepted) {
		t.Fatal("Go did not preserve the To, CC, and BCC addresses in the SES envelope")
	}
	a, b := parseNormalizedMail(t, first.Content.Raw.Data), parseNormalizedMail(t, second.Content.Raw.Data)
	if !reflect.DeepEqual(a, b) || len(a.Parts) != expectedParts {
		t.Fatal("Go and the published SES transport composed different MIME parts")
	}
}

func parseNormalizedMail(t *testing.T, data []byte) normalizedMail {
	t.Helper()
	message, err := mail.ReadMessage(strings.NewReader(string(data)))
	if err != nil || message.Header.Get("Bcc") != "" || strings.Contains(string(data), "go-bcc@example.test") {
		t.Fatal("raw MIME is malformed or disclosed a blind recipient")
	}
	from, err := mail.ParseAddress(message.Header.Get("From"))
	if err != nil {
		t.Fatal("invalid MIME sender")
	}
	reply, err := mail.ParseAddress(message.Header.Get("Reply-To"))
	if err != nil {
		t.Fatal("invalid MIME reply address")
	}
	subject, err := new(mime.WordDecoder).DecodeHeader(message.Header.Get("Subject"))
	if err != nil {
		t.Fatal("invalid MIME subject")
	}
	return normalizedMail{From: from.String(), ReplyTo: reply.String(), Subject: subject,
		Parts: readMIMEEntries(t, http.Header(message.Header), message.Body, "")}
}

func readMIMEEntries(t *testing.T, headers http.Header, body io.Reader, parent string) []mimeEntry {
	t.Helper()
	kind, args, err := mime.ParseMediaType(headers.Get("Content-Type"))
	if err != nil {
		t.Fatal("invalid MIME content type")
	}
	if strings.HasPrefix(kind, "multipart/") {
		reader := multipart.NewReader(body, args["boundary"])
		var entries []mimeEntry
		for {
			part, err := reader.NextPart()
			if errors.Is(err, io.EOF) {
				return entries
			}
			if err != nil {
				t.Fatal("invalid multipart body")
			}
			entries = append(entries, readMIMEEntries(t, http.Header(part.Header), part, parent+"/"+kind)...)
		}
	}
	content := body
	if headers.Get("Content-Transfer-Encoding") == "base64" {
		content = base64.NewDecoder(base64.StdEncoding, content)
	}
	data, err := io.ReadAll(content)
	if err != nil {
		t.Fatal("MIME payload could not be decoded")
	}
	disposition, names, _ := mime.ParseMediaType(headers.Get("Content-Disposition"))
	return []mimeEntry{{Type: kind, Parent: parent, Disposition: disposition, ID: headers.Get("Content-ID"),
		Filename: names["filename"], Content: strings.TrimSuffix(string(data), "\r\n")}}
}

const publishedSESProgram = `
import {sendMail} from '@molecule/api-emails-ses';
process.env.AWS_SES_REGION='us-west-2';
process.env.AWS_SES_ENDPOINT=process.env.GO_SES_ENDPOINT;
const message={from:{name:'Go sender',address:'go-from@example.test'},replyTo:'go-reply@example.test',
  to:'go-to@example.test',cc:'go-cc@example.test',bcc:'go-bcc@example.test',subject:'Go résumé',text:'Go plain',
  html:'<p>Go image <img src="cid:go-logo" /></p>',attachments:[
    {filename:'go-logo.png',content:Buffer.from('go-synthetic-image'),contentType:'image/png',cid:'go-logo'},
    {filename:'go-file.txt',content:Buffer.from('go attachment'),contentType:'text/plain'}]};
const fixture=process.argv[1];
if (fixture !== 'inline-and-regular') {
  delete message.text;
  delete message.html;
  delete message.attachments[0].cid;
  if (fixture === 'attachment-only') message.attachments.shift();
}
const result=await sendMail(message);
process.stdout.write(JSON.stringify(result));
`
