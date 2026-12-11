package e2b

import (
	"archive/tar"
	"bytes"
	"errors"
	"io"
	"testing"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/internal/sandboxarchive"
)

type tarFixture struct {
	header tar.Header
	data   []byte
}

func createTarFixture(t *testing.T, items ...tarFixture) []byte {
	t.Helper()
	var contents bytes.Buffer
	writer := tar.NewWriter(&contents)
	for _, item := range items {
		item.header.Size = int64(len(item.data))
		if err := writer.WriteHeader(&item.header); err != nil {
			t.Fatal("could not create an archive test header")
		}
		if _, err := writer.Write(item.data); err != nil {
			t.Fatal("could not create archive test contents")
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal("could not finish the archive test fixture")
	}
	return contents.Bytes()
}

func TestE2BArchiveImportSanitizesMetadataAndPaths(t *testing.T) {
	policy := tarFixture{header: tar.Header{Name: "go-source/go-bin", Typeflag: tar.TypeReg, Mode: 06755, Uid: 1102, Gid: 1103,
		Format: tar.FormatPAX, PAXRecords: map[string]string{"SCHILY.xattr.user.molecule-fixture": "go-test-value"}}, data: []byte{'g', 'o', 0, 253}}
	input := createTarFixture(t, policy,
		tarFixture{header: tar.Header{Name: "go-source/", Typeflag: tar.TypeDir, Mode: 0750}},
		tarFixture{header: tar.Header{Name: "go-source/go-symlink", Typeflag: tar.TypeSymlink, Linkname: "go-bin"}},
		tarFixture{header: tar.Header{Name: "go-source/go-hardlink", Typeflag: tar.TypeLink, Linkname: "go-source/go-bin"}},
	)
	var result bytes.Buffer
	if err := sandboxarchive.Sanitize(t.Context(), &result, bytes.NewReader(input), int64(len(input))); err != nil {
		t.Fatal("valid archive contents did not survive normalization")
	}
	reader := tar.NewReader(&result)
	for index, kind := range []byte{tar.TypeReg, tar.TypeDir, tar.TypeSymlink, tar.TypeLink} {
		header, err := reader.Next()
		if err != nil || header.Typeflag != kind || header.Uid != 0 || header.Gid != 0 || header.Mode&^0777 != 0 || len(header.PAXRecords) != 0 {
			t.Fatal("archive normalization did not preserve members or remove sensitive metadata")
		}
		if index == 0 {
			data, err := io.ReadAll(reader)
			if err != nil || !bytes.Equal(data, policy.data) || header.Mode != 0755 {
				t.Fatal("archive normalization lost safe permissions or binary file content")
			}
		}
	}
	if _, err := reader.Next(); err != io.EOF {
		t.Fatal("the sanitized archive did not end after its declared members")
	}
	for _, fixture := range []struct {
		name  string
		items []tarFixture
	}{
		{"parent-outside-root", []tarFixture{{header: tar.Header{Name: "../go-outside", Typeflag: tar.TypeReg}}}},
		{"absolute-path", []tarFixture{{header: tar.Header{Name: "/tmp/go-outside", Typeflag: tar.TypeReg}}}},
		{"symlink-outside-root", []tarFixture{{header: tar.Header{Name: "go-link", Typeflag: tar.TypeSymlink, Linkname: "../go-other"}}}},
		{"write-through-symlink", []tarFixture{{header: tar.Header{Name: "go-link", Typeflag: tar.TypeSymlink, Linkname: "go-other"}},
			{header: tar.Header{Name: "go-link/go-bin", Typeflag: tar.TypeReg}}}},
		{"unproven-hardlink-source", []tarFixture{{header: tar.Header{Name: "go-link", Typeflag: tar.TypeLink, Linkname: "go-other"}}}},
		{"device", []tarFixture{{header: tar.Header{Name: "go-device", Typeflag: tar.TypeChar, Devmajor: 1, Devminor: 3}}}},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			input := createTarFixture(t, fixture.items...)
			if err := sandboxarchive.Sanitize(t.Context(), io.Discard, bytes.NewReader(input), 16<<10); !errors.Is(err, codesandbox.ErrInput) {
				t.Fatal("the unsupported archive member was accepted")
			}
		})
	}
	if err := sandboxarchive.Sanitize(t.Context(), io.Discard, bytes.NewReader(input), int64(len(input)-1)); !errors.Is(err, codesandbox.ErrInput) {
		t.Fatal("the decoder accepted an archive above its input budget")
	}
}
