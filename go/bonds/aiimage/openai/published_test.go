package openai

import (
	"bytes"
	"encoding/base64"
	"errors"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/aiimage"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

func TestPublishedOpenAIImagesWire(t *testing.T) {
	root := os.Getenv("MOLECULE_TEST_OPENAI_IMAGES_NODE_DIR")
	if root == "" {
		t.Skip("requires the published TypeScript OpenAI image bond")
	}
	if !filepath.IsAbs(root) {
		t.Fatal("configure an absolute path for the OpenAI image reference")
	}
	command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedOpenAIImagesWire)
	command.Dir = root
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_IMAGE_FIXTURE=" + base64.StdEncoding.EncodeToString(samplePNG(t))}
	if err := command.Run(); err != nil {
		t.Fatal("the published OpenAI image provider disagreed with the generation or multipart edit contract")
	}
}

const publishedOpenAIImagesWire = `
import assert from 'node:assert/strict';
import {createProvider} from '@molecule/api-ai-image-generation-openai';
const encoded=process.env.GO_IMAGE_FIXTURE;
const provider=createProvider({apiKey:'go-fixture',baseUrl:'https://api.openai.com'});
let calls=0;
globalThis.fetch=async(url,options)=>{
  calls++;
  assert.equal(options.method,'POST');
  assert.equal(new Headers(options.headers).get('Authorization'),'Bearer go-fixture');
  const operation=String(url).split('/').at(-1);
  if(operation==='generations'){
    const body=JSON.parse(options.body);
    if(calls<=2){
      assert.deepEqual(body,{model:'gpt-image-1',prompt:'go-colors',n:1,size:'1536x1024',output_format:'png',quality:'low'});
      if(calls===1) return new Response(null,{status:429,headers:{'Retry-After':'0'}});
    }else{
      assert.deepEqual(body,{model:'dall-e-3',prompt:'go-colors',n:1,size:'1024x1792',response_format:'b64_json'});
      return Response.json({data:[{url:'https://images.example.test/go-image',revised_prompt:'go-revised'}]});
    }
  }else{
    assert.equal(operation,'edits');
    assert.equal(options.body.get('model'),'gpt-image-1');
    assert.equal(options.body.get('prompt'),'go-edit');
    assert.equal(options.body.get('size'),'512x512');
    for(const name of ['image','mask']){
      const part=options.body.get(name);
      assert.equal(part.name,name+'.png');
      assert.equal(part.type,'image/png');
      assert.equal(Buffer.from(await part.arrayBuffer()).toString('base64'),encoded);
    }
  }
  return Response.json({data:[{b64_json:encoded}]});
};
assert.deepEqual(await provider.generate({prompt:'go-colors',size:'1792x1024',style:'natural',quality:'low'}),
  {model:'gpt-image-1',images:[{base64:encoded}]});
assert.deepEqual(await provider.generate({prompt:'go-colors',model:'dall-e-3',size:'512x768',responseFormat:'base64'}),
  {model:'dall-e-3',images:[{url:'https://images.example.test/go-image',revisedPrompt:'go-revised'}]});
assert.deepEqual(await provider.edit({image:encoded,mask:encoded,prompt:'go-edit',size:'512x512'}),
  {model:'gpt-image-1',images:[{base64:encoded}]});
assert.equal(calls,4);
`

func TestOpenAIImageEditLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_AI_IMAGES") != "1" || os.Getenv("OPENAI_API_KEY") == "" {
		t.Skip("OpenAI image editing requires configured credentials and explicit opt-in")
	}
	const model = "gpt-image-2"
	provider, err := New(Config{BaseURL: "https://api.openai.com", DefaultModel: model, Timeout: 150 * time.Second})
	if err != nil {
		t.Fatal("could not initialize OpenAI image editing")
	}
	canvas := image.NewRGBA(image.Rect(0, 0, 512, 512))
	draw.Draw(canvas, canvas.Bounds(), image.NewUniform(color.RGBA{R: 32, G: 148, B: 220, A: 255}), image.Point{}, draw.Src)
	var reference bytes.Buffer
	if err := png.Encode(&reference, canvas); err != nil {
		t.Fatal("could not encode the synthetic reference image")
	}
	result, err := provider.Edit(t.Context(), aiimage.Edit{Prompt: "Change this solid blue square to solid yellow. No text.",
		Image: aiimage.Reference{Data: reference.Bytes()}, Size: "1024x1024", N: 1})
	if err != nil {
		var failure *vendorwire.Failure
		if errors.As(err, &failure) {
			t.Fatalf("OpenAI image editing returned HTTP %d", failure.Status)
		}
		t.Fatalf("OpenAI image editing did not complete (%T)", err)
	}
	if len(result.Images) != 1 || result.Model != model {
		t.Fatal("OpenAI did not return one image from the selected edit model")
	}
	config, format, err := image.DecodeConfig(base64.NewDecoder(base64.StdEncoding, strings.NewReader(result.Images[0].Base64)))
	if err != nil || format != "png" || config.Width != 1024 || config.Height != 1024 {
		t.Fatal("the native edit response did not contain a usable 1024px PNG")
	}
}
